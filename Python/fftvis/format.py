"""Binary FFTVIS v2/v3 container and time-based playback."""
from dataclasses import dataclass, field
from enum import IntEnum, IntFlag
from io import BytesIO
from pathlib import Path
import struct
import math
import numpy as np

MAGIC = b"FFTVIS\0\0"
MAX_BANDS = (65535 - 60) // 4 - 1
DEFAULT_MAX_PAYLOAD = 512 * 1024 * 1024


class FvzCodec(IntEnum):
    NONE = 0
    ZSTD = 1
    BROTLI = 2


class CompressionType(IntFlag):
    UNCOMPRESSED = 0
    ZSTD = 1
    QUANTIZE = 2
    DELTA_ENCODE = 4


class QuantizeLevel(IntEnum):
    Q16 = 0
    Q8 = 1


class SpectrogramMapping(IntEnum):
    NORMALIZED = 0
    MEL = 1
    LOG10 = 2


@dataclass
class Metadata:
    version: int = 3
    fft_resolution: int = 0
    num_bands: int = 0
    frame_rate: int = 0
    total_frames: int = 0
    channels: int = 1
    quantize_bits: int = 8
    codec: FvzCodec = FvzCodec.BROTLI
    delta_encoded: bool = True
    max_amplitude: float = 0
    decay_per_second: float = 0
    sample_rate: int = 0
    mapping: SpectrogramMapping = SpectrogramMapping.NORMALIZED
    db_floor: float = 0
    db_range: float = 0
    frequency_min: float = 0
    frequency_max: float = 0
    band_edges: np.ndarray = field(default_factory=lambda: np.empty(0, dtype=np.float32))
    legacy_compression_type: int = 0
    legacy_quantize8: bool = False
    header_size: int = 0

    @property
    def duration(self):
        """Duration in seconds."""
        return self.total_frames / self.frame_rate if self.frame_rate else 0.0

    def band_range(self, min_hz, max_hz):
        if len(self.band_edges) != self.num_bands + 1:
            return 0, self.num_bands
        centres = np.sqrt(np.maximum(self.band_edges[:-1].astype(float), 1e-3) * self.band_edges[1:])
        bins = np.flatnonzero((centres >= min_hz) & (centres < max_hz))
        return (int(bins[0]), int(bins[-1]) + 1) if len(bins) else (0, 0)


class FrequencyVisualizer:
    def __init__(self, metadata, channels):
        self.metadata = self.header = metadata
        self.channels = channels  # float32 [channel, frame, band]

    @property
    def frames(self):
        return self.channels[0]

    def get_frame_from_time(self, time_ms, channel=0, interpolate=True, destination=None):
        if not math.isfinite(time_ms):
            raise ValueError("Playback time must be finite")
        ch = self.channels[min(max(int(channel), 0), len(self.channels) - 1)]
        out = np.empty(self.metadata.num_bands, np.float32) if destination is None else destination
        if len(out) < self.metadata.num_bands:
            raise ValueError("Destination too short")
        if not len(ch):
            out[:] = 0
            return out
        exact = max(0, time_ms * self.metadata.frame_rate / 1000)
        last = len(ch) - 1
        target = out[:self.metadata.num_bands]
        if interpolate:
            a = min(math.floor(exact), last)
            b = min(a + 1, last)
            t = np.float32(exact - math.floor(exact))
            target[:] = ch[a] + (ch[b] - ch[a]) * t
        else:
            target[:] = ch[min(round(exact), last)]
        return out


def _exact(stream, n):
    data = bytearray()
    while len(data) < n:
        chunk = stream.read(n - len(data))
        if not chunk:
            raise ValueError("Truncated FVZ data")
        data.extend(chunk)
    return bytes(data)


def _read_header(stream):
    start = _exact(stream, 12)
    version = AudioDecoder.validate_format(start)
    if version == 3:
        h = start + _exact(stream, 48)
        hs, channels, bits, fft, bands, fps, frames, rate = struct.unpack_from("<HBBIHHII", h, 12)
        if hs < 60 or channels not in (1, 2) or not 4 <= bits <= 16 or not bands or not fps:
            raise ValueError("Invalid v3 header")
        amp, decay, floor, drange, fmin, fmax = struct.unpack_from("<6f", h, 32)
        codec, flags, mapping = struct.unpack_from("<BBB", h, 56)
        rest = _exact(stream, hs - 60)
        edges = np.frombuffer(rest, dtype="<f4", count=min(bands + 1, len(rest) // 4)).copy()
        return Metadata(version=3, header_size=hs, channels=channels, quantize_bits=bits,
                        fft_resolution=fft, num_bands=bands, frame_rate=fps, total_frames=frames,
                        sample_rate=rate, max_amplitude=amp, decay_per_second=decay, db_floor=floor,
                        db_range=drange, frequency_min=fmin, frequency_max=fmax, codec=codec,
                        delta_encoded=bool(flags & 1), mapping=mapping, band_edges=edges)
    if version == 2:
        h = start + _exact(stream, 24)
        fft, bands, fps, frames, amp, ct = struct.unpack_from("<IHHIfH", h, 12)
        if not bands or not fps:
            raise ValueError("Invalid v2 header")
        q8 = bool(h[32])
        return Metadata(version=2, header_size=36, fft_resolution=fft, num_bands=bands,
                        frame_rate=fps, total_frames=frames, max_amplitude=amp,
                        legacy_compression_type=ct, legacy_quantize8=q8, codec=FvzCodec.ZSTD if ct & 1 else FvzCodec.NONE,
                        delta_encoded=bool(ct & 4), quantize_bits=8 if ct & 2 and q8 else 16)
    raise ValueError(f"Unsupported FVZ version: {version}. Versions 2 and 3 are supported.")


class FvzFormat:
    CURRENT_VERSION = 3
    MIN_QUANTIZE_BITS = 4
    MAX_QUANTIZE_BITS = 16

    @staticmethod
    def pack(md, channels):
        arr = np.asarray(channels, dtype=np.float64)
        if arr.ndim != 3 or arr.shape[0] not in (1, 2) or arr.shape[2] != md.num_bands or not 1 <= md.num_bands <= MAX_BANDS:
            raise ValueError("Expected [channel, frame, band] array")
        bits = md.quantize_bits
        if not 4 <= bits <= 16 or not np.isfinite(arr).all():
            raise ValueError("Invalid quantize bits or non-finite frames")
        dtype = np.dtype("<u2" if bits > 8 else "u1")
        # Frame-major on disk; np.rint matches .NET's midpoint-to-even rounding.
        q = np.rint(np.clip(arr, 0, 1).transpose(1, 0, 2) * ((1 << bits) - 1)).astype(dtype)
        if md.delta_encoded and len(q):
            q[1:] = q[1:] - q[:-1]  # unsigned wrapping at storage width
        return q.tobytes()

    @staticmethod
    def unpack(md, raw):
        wide = md.quantize_bits > 8
        dtype = np.dtype("<u2" if wide else "u1")
        count = md.total_frames * md.channels * md.num_bands
        q = np.frombuffer(raw, dtype=dtype, count=count).reshape(md.total_frames, md.channels, md.num_bands)
        if md.delta_encoded:
            q = np.cumsum(q, axis=0, dtype=dtype)
        scale = np.float32(1 / ((1 << md.quantize_bits) - 1))
        return np.ascontiguousarray(q.transpose(1, 0, 2), dtype=np.float32) * scale

    @staticmethod
    def compress(raw, codec, level=-1):
        if codec == FvzCodec.NONE:
            return raw
        if codec == FvzCodec.BROTLI:
            import brotli
            return brotli.compress(raw, quality=5 if level < 0 else min(11, max(0, level)), lgwin=24)
        if codec == FvzCodec.ZSTD:
            import zstandard
            return zstandard.ZstdCompressor(level=19 if level < 0 else min(22, max(1, level))).compress(raw)
        raise ValueError(f"Unknown codec: {codec}")

    @staticmethod
    def decompress(raw, codec, expected=None):
        if codec == FvzCodec.NONE:
            return raw
        if codec == FvzCodec.BROTLI:
            import brotli
            if expected is None:
                return brotli.decompress(raw)
            decoder = brotli.Decompressor()
            data = bytearray()
            for i in range(0, len(raw), 4096):
                data.extend(decoder.process(raw[i:i+4096]))
                if len(data) > expected:
                    raise ValueError("Brotli payload exceeds declared size")
            if not decoder.is_finished():
                raise ValueError("Incomplete Brotli stream")
            return bytes(data)
        if codec == FvzCodec.ZSTD:
            import zstandard
            decoder = zstandard.ZstdDecompressor()
            if expected is None:
                return decoder.decompress(raw)
            with decoder.stream_reader(raw) as reader:
                data = reader.read(expected + 1)
                if len(data) > expected:
                    raise ValueError("Zstd payload exceeds declared size")
                return data
        raise ValueError(f"Unknown codec: {codec}")

    @staticmethod
    def write(metadata, channels, compression_level=-1, *, output=None):
        arr = np.asarray(channels, dtype=np.float64)
        raw = FvzFormat.pack(metadata, arr)
        md = metadata
        if not 1 <= md.frame_rate <= 65535:
            raise ValueError("Invalid frame rate")
        payload = FvzFormat.compress(raw, md.codec, compression_level)
        hs = 60 + 4 * (md.num_bands + 1)
        header = bytearray(hs)
        struct.pack_into("<8siHBBIHHII6f4B", header, 0, MAGIC, 3, hs, arr.shape[0],
                         md.quantize_bits, md.fft_resolution, md.num_bands, md.frame_rate,
                         arr.shape[1], md.sample_rate, md.max_amplitude, md.decay_per_second,
                         md.db_floor, md.db_range, md.frequency_min, md.frequency_max,
                         md.codec, int(md.delta_encoded), md.mapping, 0)
        edges = np.zeros(md.num_bands + 1, dtype="<f4")
        n = min(len(md.band_edges), len(edges))
        edges[:n] = md.band_edges[:n]
        header[60:] = edges.tobytes()
        if output is None:
            return bytes(header) + struct.pack("<I", len(payload)) + payload
        output.write(header)
        output.write(struct.pack("<I", len(payload)))
        output.write(payload)
        return None


def _unpack_v2(md, raw):
    quant, delta, q8 = bool(md.legacy_compression_type & 2), md.delta_encoded, md.legacy_quantize8
    dtype = "<f8" if not quant else ("i1" if q8 else "<i2") if delta else ("u1" if q8 else "<u2")
    q = np.frombuffer(raw, dtype=dtype, count=md.total_frames * md.num_bands).reshape(md.total_frames, md.num_bands)
    if delta:
        q = np.cumsum(q, axis=0, dtype=q.dtype)
    if quant:
        q = (q.astype(np.float64) / (127 if q8 else 32767) + 1) / 2 if delta else q.astype(np.float64) / (255 if q8 else 65535)
    return q.astype(np.float32)[None, ...]


class AudioDecoder:
    @staticmethod
    def validate_format(start):
        if len(start) < 12 or bytes(start[:6]) != b"FFTVIS":
            return -1
        return struct.unpack_from("<i", start, 8)[0]

    @staticmethod
    def read_header(source):
        if isinstance(source, (str, Path)):
            with open(source, "rb") as stream:
                return _read_header(stream)
        return _read_header(source if hasattr(source, "read") else BytesIO(source))

    @staticmethod
    def decode(source, *, max_payload_bytes=DEFAULT_MAX_PAYLOAD):
        if isinstance(source, (str, Path)):
            with open(source, "rb") as stream:
                return AudioDecoder.decode(stream, max_payload_bytes=max_payload_bytes)
        stream = source if hasattr(source, "read") else BytesIO(source)
        md = _read_header(stream)
        width = (2 if md.quantize_bits > 8 else 1) if md.version == 3 else (
            (1 if md.legacy_quantize8 else 2) if md.legacy_compression_type & 2 else 8)
        expected = md.total_frames * md.channels * md.num_bands * width
        if expected > max_payload_bytes:
            raise ValueError("FVZ payload exceeds size limit")
        size = struct.unpack("<I", _exact(stream, 4))[0] if md.version == 3 or md.codec != FvzCodec.NONE else expected
        if size > max_payload_bytes:
            raise ValueError("Compressed FVZ payload exceeds size limit")
        raw = FvzFormat.decompress(_exact(stream, size), md.codec, expected)
        if len(raw) < expected:
            raise ValueError("Truncated decoded FVZ payload")
        return FrequencyVisualizer(md, FvzFormat.unpack(md, raw) if md.version == 3 else _unpack_v2(md, raw))

    read_file = decode
    decode_memory_stream = decode
