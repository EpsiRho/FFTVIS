"""Generate FFTVIS frames from channel-first PCM or FFmpeg-readable files."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
import json
import math
import os
import subprocess
import numpy as np
from .format import Metadata, FrequencyVisualizer, FvzFormat, FvzCodec, SpectrogramMapping, MAX_BANDS


@dataclass(frozen=True)
class EncoderOptions:
    bar_count: int = 64
    db_floor: float = -80
    db_range: float = 90
    frequency_min: float = 20
    frequency_max: float = 20000
    smoothness: int = 0
    bin_map: SpectrogramMapping = SpectrogramMapping.NORMALIZED
    fft_resolution: int = 4096
    fps: int = 60
    stereo: bool = False
    target_sample_rate: int = 0
    quantize_bits: int = 8
    delta_encode: bool = True
    codec: FvzCodec = FvzCodec.BROTLI
    compression_level: int = -1
    decay_per_second: float = 0
    max_threads: int = 0

    def validate(self):
        def integer(v, lo, hi):
            return isinstance(v, int) and lo <= v <= hi
        if not integer(self.bar_count, 1, MAX_BANDS) or not integer(self.fps, 1, 65535):
            raise ValueError("Invalid bar count or FPS")
        n = self.fft_resolution
        if not integer(n, 256, 2**30) or n & (n - 1):
            raise ValueError("FFT resolution must be a power of two >= 256")
        if not all(map(math.isfinite, (self.db_floor, self.db_range, self.frequency_min, self.frequency_max, self.decay_per_second))):
            raise ValueError("Non-finite generation setting")
        if self.db_range <= 0 or self.frequency_min <= 0 or (self.frequency_max != -1 and self.frequency_max <= self.frequency_min):
            raise ValueError("Invalid dB or frequency range")
        if not integer(self.smoothness, 0, 2**31-1) or not integer(self.quantize_bits, 4, 16):
            raise ValueError("Invalid smoothness or quantize bits")
        if self.decay_per_second < 0 or not integer(self.target_sample_rate, 0, 0xffffffff) or not integer(self.max_threads, 0, 2**31-1):
            raise ValueError("Invalid decay, sample rate or max_threads")
        if not isinstance(self.compression_level, int):
            raise ValueError("Invalid compression level")
        FvzCodec(self.codec)
        SpectrogramMapping(self.bin_map)


def _hermite(t, t0, p0, m0, t1, p1, m1):
    dt = t1 - t0
    h = (t - t0) / dt
    h2, h3 = h*h, h*h*h
    return (2*h3-3*h2+1)*p0 + (h3-2*h2+h)*dt*m0 + (-2*h3+3*h2)*p1 + (h3-h2)*dt*m1


def _tri_ease(t):
    l, h, w = .40, .95, .02
    if t <= 0 or t >= 1:
        return min(1, max(0, t))
    if t < l-w:
        return .5*math.sqrt(t/l)
    if t < l+w:
        return _hermite(t, l-w, .5*math.sqrt((l-w)/l), .25*((l-w)/l)**(-.5)/l,
                        l+w, .5+w/(h-l)*.4, .4/(h-l))
    if t < h-w:
        return .5+(t-l)/(h-l)*.4
    if t < h+w:
        return _hermite(t, h-w, .5+(h-w-l)/(h-l)*.4, .4/(h-l),
                        h+w, .9+.1*(w/(1-h))**.9, .09*(w/(1-h))**(-.1)/(1-h))
    return .9+.1*((t-h)/(1-h))**.9


class FrameBuilder:
    def __init__(self, options=None):
        self.options = options or EncoderOptions()
        self.options.validate()
        self.rate = 0
        self.max_magnitude = 0.0

    def prepare(self, rate):
        if rate == self.rate:
            return
        o = self.options
        n, rows = o.fft_resolution, o.bar_count
        fmin, fmax = o.frequency_min, rate/2 if o.frequency_max == -1 else min(o.frequency_max, rate/2)
        if rate <= 0 or fmax <= fmin:
            raise ValueError("Frequency minimum must be below Nyquist")
        mel = o.bin_map == SpectrogramMapping.MEL
        if mel:
            def to_mel(f): return 2595*math.log10(1+f/700)
            def inv(m): return 700*(10**(m/2595)-1)
            start = to_mel(fmin)
            step = (to_mel(fmax)-start)/(rows+1)
            search = np.array([inv(start+i*step) for i in range(rows+2)])
            self.edges = np.array([inv(start+(i+.5)*step) for i in range(rows+1)])
        else:
            start, span = math.log10(fmin), math.log10(fmax)-math.log10(fmin)
            self.edges = search = np.array([10**(start+span*(_tri_ease(i/rows) if o.bin_map == 0 else i/rows)) for i in range(rows+1)])
        idx = np.arange(1, n//2+1)
        freqs = idx*rate/n
        valid = (freqs >= (fmin if mel else search[0])) & (freqs < (fmax if mel else search[-1]))
        idx, freqs = idx[valid], freqs[valid]
        k = np.searchsorted(search, freqs, side="right") - 1
        if mel:
            valid = (k > 0) & (k < len(search)-1)
            idx, freqs, k = idx[valid], freqs[valid], k[valid]
            t = (search[k+1]-freqs)/(search[k+1]-search[k])
            valid = t >= 0
            self.idx, self.k, self.t = idx[valid], k[valid]-1, t[valid]
            self.count = np.bincount(self.k, minlength=rows).astype(float)
        else:
            self.idx, self.k = idx, k
            self.t = (freqs-search[k])/(search[k+1]-search[k])
            self.neighbours = k+1 < rows
            self.count = np.bincount(k, weights=1-self.t, minlength=rows) + np.bincount(
                k[self.neighbours]+1, weights=self.t[self.neighbours], minlength=rows)
        self.window = .5-.5*np.cos(np.arange(n)*(2*math.pi/(n-1)))
        self.rate = rate

    def get_band_edges(self, rate):
        self.prepare(rate)
        return self.edges.copy()

    def process_data(self, samples, sample_rate):
        self.prepare(sample_rate)
        o = self.options
        n, rows = o.fft_resolution, o.bar_count
        x = np.zeros(n, dtype=np.float64)
        samples = np.asarray(samples, dtype=np.float32)[:n]
        x[:len(samples)] = np.where(np.isfinite(samples), samples, 0)
        x -= x.mean()
        mags = 2*np.abs(np.fft.rfft(x*self.window))/n
        mags[~np.isfinite(mags)] = 0
        e = mags[self.idx]**2
        mel = o.bin_map == SpectrogramMapping.MEL
        if mel:
            power = np.bincount(self.k, weights=e*self.t, minlength=rows)
        else:
            v = self.neighbours
            power = np.bincount(self.k, weights=e*(1-self.t), minlength=rows) + np.bincount(
                self.k[v]+1, weights=e[v]*self.t[v], minlength=rows)
        valid = self.count > 0
        frame = np.zeros(rows, dtype=np.float64)
        rms = np.sqrt(power[valid]/self.count[valid])*np.sqrt(self.count[valid])
        db = np.clip((20*np.log10(rms+1e-20)-o.db_floor)/o.db_range, 0, 1)
        frame[valid] = db if mel else 1/(1+np.exp(-15*(db-.4)))
        if o.smoothness:
            idx = np.arange(rows)
            a, b = np.maximum(0, idx-o.smoothness), np.minimum(rows, idx+o.smoothness+1)
            prefix = np.concatenate(([0.], np.cumsum(frame)))
            frame = (prefix[b]-prefix[a])/(b-a)
        self.max_magnitude = max(self.max_magnitude, float(frame.max()))
        return frame


class AudioEncoder:
    def __init__(self, options=None):
        self.options = options or EncoderOptions()
        self.options.validate()
        self.audio = None
        self.sample_rate = 0
        self.generated_channels = np.empty((0, 0, self.options.bar_count), np.float64)
        self.band_edges = np.empty(0, np.float64)
        self.max_amplitude = 0.0

    @property
    def generated_frames(self):
        return self.generated_channels[0] if len(self.generated_channels) else np.empty((0, self.options.bar_count))

    @property
    def total_frames(self):
        return len(self.generated_frames)

    @property
    def bar_count(self): return self.options.bar_count
    @property
    def fps(self): return self.options.fps
    @property
    def fft_resolution(self): return self.options.fft_resolution

    def load_samples(self, channels, sample_rate):
        if not isinstance(sample_rate, (int, np.integer)) or sample_rate <= 0:
            return False
        data = np.asarray(channels, dtype=np.float32)
        if data.ndim == 1:
            data = data[None, :]
        if data.ndim != 2:
            raise ValueError("PCM must be [channel, sample]")
        if not data.shape[0] or not data.shape[1]:
            return False
        if self.options.stereo and len(data) >= 2:
            self.audio = data[:2].copy()
        else:
            # Accumulate in float32, as C# LoadSamples does.
            mix = np.zeros(data.shape[1], dtype=np.float32)
            for ch in data:
                mix += ch
            self.audio = (mix/len(data))[None, :]
        self.sample_rate = int(sample_rate)
        self.generated_channels = np.empty((0, 0, self.bar_count))
        self.band_edges = np.empty(0)
        self.max_amplitude = 0.0
        return True

    def load_audio(self, path, target_sample_rate=None):
        path = str(path)
        target = self.options.target_sample_rate if target_sample_rate is None else target_sample_rate
        if not isinstance(target, int) or target < 0:
            raise ValueError("Invalid target sample rate")
        probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0",
                                "-show_entries", "stream=sample_rate,channels", "-of", "json", path],
                               check=True, capture_output=True)
        streams = json.loads(probe.stdout)["streams"]
        if not streams:
            return False
        rate, count = target or int(streams[0]["sample_rate"]), int(streams[0]["channels"])
        result = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-ar", str(rate),
                                 "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"], check=True, capture_output=True)
        return self.load_samples(np.frombuffer(result.stdout, "<f4").reshape(-1, count).T, rate)

    def generate_frames(self, progress=None, cancel=None):
        if self.audio is None:
            return False
        o = self.options
        n, hop = o.fft_resolution, self.sample_rate / o.fps
        total = math.ceil(self.audio.shape[1] / hop)
        channels = len(self.audio)
        output = np.empty((channels, total, o.bar_count), dtype=np.float64)
        # Chunk work to avoid creating one future per audio frame.
        jobs = [(c, start, min(start+128, total)) for c in range(channels) for start in range(0, total, 128)]

        def build(job):
            c, first, end = job
            builder = FrameBuilder(o)
            audio = self.audio[c]
            window = np.zeros(n, np.float32)
            for i in range(first, end):
                if cancel is not None and cancel.is_set():
                    raise InterruptedError("Frame generation cancelled")
                start = round(i*hop)-n//2
                a, b = max(0, start), min(len(audio), start+n)
                window.fill(0)
                if b > a:
                    window[a-start:b-start] = audio[a:b]
                output[c, i] = builder.process_data(window, self.sample_rate)
            return end-first, builder.max_magnitude

        done, peak = 0, 0.
        workers = min(len(jobs), o.max_threads or min(os.cpu_count() or 1, 8))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for count, maximum in pool.map(build, jobs):
                done += count
                peak = max(peak, maximum)
                if progress:
                    progress(done/(total*channels))
        if o.decay_per_second > 0:
            step = o.decay_per_second/o.fps
            for frames in output:
                held = np.zeros(o.bar_count)
                for frame in frames:
                    held = np.maximum(frame, held-step)
                    frame[:] = held
        self.generated_channels = output
        self.max_amplitude = float(np.float32(peak))
        self.band_edges = FrameBuilder(o).get_band_edges(self.sample_rate)
        return True

    def build_metadata(self):
        o = self.options
        f32 = lambda v: float(np.float32(v))
        return Metadata(fft_resolution=o.fft_resolution, num_bands=o.bar_count, frame_rate=o.fps,
                        total_frames=self.total_frames, channels=max(1, len(self.generated_channels)),
                        quantize_bits=o.quantize_bits, codec=o.codec, delta_encoded=o.delta_encode,
                        max_amplitude=self.max_amplitude, decay_per_second=f32(o.decay_per_second),
                        sample_rate=self.sample_rate, mapping=o.bin_map, db_floor=f32(o.db_floor),
                        db_range=f32(o.db_range), frequency_min=f32(o.frequency_min),
                        frequency_max=f32(self.sample_rate/2 if o.frequency_max == -1 else o.frequency_max),
                        band_edges=self.band_edges.astype(np.float32))

    def get_generated_frames(self):
        if not self.total_frames:
            return None
        md = self.build_metadata()
        return FrequencyVisualizer(md, FvzFormat.unpack(md, FvzFormat.pack(md, self.generated_channels)))

    def save(self, output=None):
        if not self.total_frames:
            raise ValueError("Generate frames first")
        return FvzFormat.write(self.build_metadata(), self.generated_channels, self.options.compression_level, output=output)

    def save_to_file(self, path):
        if not self.total_frames:
            return False
        path = Path(path)
        if path.suffix.lower() != ".fvz":
            path = Path(str(path)+".fvz")
        with path.open("wb") as stream:
            self.save(stream)
        return True

    save_file_to_memory = save
