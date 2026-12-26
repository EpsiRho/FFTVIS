# FFTVIS Python

NumPy-based FFTVIS encoder (v3) and decoder (v2/v3), with Brotli, Zstd and uncompressed payload support. Python 3.10+.

```sh
python -m pip install ./Python
```

```python
from fftvis import AudioEncoder, AudioDecoder, EncoderOptions, FvzCodec, SpectrogramMapping

encoder = AudioEncoder(EncoderOptions(
    bar_count=64, fps=60, fft_resolution=4096,
    quantize_bits=8, delta_encode=True, codec=FvzCodec.BROTLI,
    stereo=True, decay_per_second=2,
    bin_map=SpectrogramMapping.NORMALIZED,
))
encoder.load_audio("song.flac")  # FFmpeg and ffprobe on PATH
# Or encoder.load_samples([left_pcm, right_pcm], 48000)
encoder.generate_frames(progress=lambda fraction: print(fraction))
encoder.save_to_file("song.fvz")

fv = AudioDecoder.read_file("song.fvz")
frame = fv.get_frame_from_time(1234)  # milliseconds
right = fv.get_frame_from_time(1234, channel=1)
start, end = fv.metadata.band_range(20, 150)
print(frame[start:end])
```

The Python API uses snake_case. PCM input is float32, channel-first (channels × samples); a one-dimensional array is accepted for mono. If stereo is false, all channels are averaged; otherwise the first two are retained. Raw PCM is analyzed at its supplied sample rate, as in C#. File decoding uses FFmpeg, optionally resampling to target_sample_rate, not NAudio/WDL.

`fv.channels` is a float32 NumPy array with shape (channels, frames, bands); `fv.frames` accesses the first channel. `get_frame_from_time(ms, channel=0, interpolate=True, destination=None)` accepts a reusable NumPy destination. Header duration is in seconds.

- `AudioDecoder.decode(source)` accepts bytes, a path, or a binary stream; `read_header(source)` reads only metadata.
- `encoder.save()` returns bytes, and `encoder.save(stream)` writes to a binary stream.
- `encoder.get_generated_frames()` returns quantized values without compression.
- `FvzFormat.write(metadata, channels)` encodes precomputed frames directly.
- `generate_frames(progress=None, cancel=None)` accepts a progress callback and an optional threading.Event. NumPy performs FFTs; max_threads controls worker count (0 selects up to eight workers automatically).

All generation and storage options from the C# EncoderOptions are available in snake_case. The v3 uint16 header size limits encodable bars to 16,367. Generation uses the same band mapping, centered windows, and quantization rules; identical PCM is required for meaningful numerical comparisons across decoders.

Run unit tests from the repository root:

```sh
python -m unittest discover -s Python/tests
```
