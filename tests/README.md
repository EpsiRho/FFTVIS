# Cross-language interoperability

CI generates deterministic two-channel PCM and encodes it using C#, JavaScript and Python, then has each read the other implementations' files. It checks band edges, frame counts, and decoded values (within one quantization step for potential FFT floating-point differences). The original C# ZstdNet dependency is not bundled on Linux, so C# Zstd cases are skipped there; JS/Python still exercise both codecs. No music files or binaries are committed.

Run from the checkout root with Node 24, Python dependencies installed and the .NET 8 and 10 SDKs:

```sh
mkdir -p /tmp/fvz-interop
node tests/interop.js /tmp/fvz-interop write
python tests/interop.py /tmp/fvz-interop write
dotnet run --project tests/Interop -- /tmp/fvz-interop write
node tests/interop.js /tmp/fvz-interop verify
python tests/interop.py /tmp/fvz-interop verify
dotnet run --project tests/Interop -- /tmp/fvz-interop verify
```
