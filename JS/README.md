# FFTVIS JavaScript

Read FVZ v2 and v3 files and generate v3 frequency visualization files in Node.js or a browser. The API uses camelCase. No npm dependencies are required on Node 24; older Node versions may need a Zstd codec.

## Node.js

Install from a checkout:

```sh
npm install ./JS
```

```js
import { AudioEncoder, AudioDecoder, FvzCodec, SpectrogramMapping } from "fftvis";

const encoder = new AudioEncoder({
    barCount: 64, fps: 60, fftResolution: 4096,
    quantizeBits: 8, deltaEncode: true, codec: FvzCodec.Brotli,
    stereo: true, decayPerSecond: 2,
    binMap: SpectrogramMapping.Normalized,
});

await encoder.loadAudio("song.flac"); // FFmpeg and ffprobe on PATH
// Or encoder.loadSamples([leftPCM, rightPCM], 48000);
encoder.generateFrames(fraction => console.log(fraction));
await encoder.saveToFile("song.fvz");

const fv = await AudioDecoder.readFile("song.fvz");
const frame = fv.getFrameFromTime(1234); // milliseconds
const right = fv.getFrameFromTime(1234, 1);
const [start, end] = fv.metadata.bandRange(20, 150);
console.log(frame.subarray(start, end));
```

CommonJS users can use `require("fftvis")`. `save()` and `saveFileToMemory()` resolve to a Uint8Array; `FvzFormat.write(metadata, channels)` can also write precomputed frames directly. `AudioDecoder.readHeader(bytes)` returns metadata without decoding the payload. `getGeneratedFrames()` returns the quantized visualizer without compression or disk I/O.

## Browser (no bundler)

```html
<script src="fvzDecoder.js"></script>
<script src="fvzEncoder.js"></script>
<script>
async function makeFVZ(file) {
    // None works everywhere. Brotli/Zstd need native compression or a codec adapter.
    const encoder = new AudioEncoder({ codec: FvzCodec.None });
    await encoder.loadAudio(file);
    encoder.generateFrames();
    const bytes = await encoder.save();
    return new Blob([bytes], { type: "application/octet-stream" });
}
</script>
```

Already decoded Web Audio `AudioBuffer` objects can be passed to `loadAudioBuffer(buffer)` or `loadAudio(buffer)`. Browser file decoding uses AudioContext (which may resample to its own rate if no target rate is specified). Raw PCM inputs use the supplied sample rate; the target sample rate applies to file decoding only, as in C#.

Decoding is backwards compatible with the original JavaScript decoder:

```js
const fv = await AudioDecoder.readFile(await file.arrayBuffer(), {
    zstd: fzstd.decompress, // optional codec adapters
    brotli: myBrotliDecompress,
});
const frame = AudioDecoder.frameAt(fv, audio.currentTime * 1000);
```

`fv.header` and `fv.metadata` are the same object, `fv.channels[channel][frame][band]` holds Float32Array frames, and `fv.frames` is the first channel. A caller-supplied Float32Array can be reused: `fv.getFrameFromTime(ms, 0, true, destination)`.

Node uses built-in zlib Brotli/Zstd where available. Other runtimes try native CompressionStream/DecompressionStream; pass codec adapters if unavailable. For encoding, `encoder.save({ brotli: (bytes, level) => compress(bytes, level) })` accepts sync or async functions (or objects with a compress method). An explicit compression level requires an adapter when native browser compression cannot set quality. The older bare Zstd decompressor argument to readFile remains supported.

The original `VisualizerPlayer.js` is still available. For media-synchronized playback, use the actual media time rather than the standalone player's timer.

## Generation and constraints

The options mirror the C# library (camelCase): barCount, dbFloor, dbRange, frequencyMin/Max, smoothness, binMap, fftResolution, fps, stereo, targetSampleRate, quantizeBits, deltaEncode, codec, compressionLevel, decayPerSecond, maxThreads. JS runs generation synchronously on the calling thread; maxThreads is reserved for API compatibility. Move generation to a Web Worker for long audio. A progress callback and an AbortSignal can be supplied to generateFrames; the signal must be observable during synchronous work (e.g. set by the progress callback).

Compression defaults match C# in Node, but browser implementations may choose their own defaults. FFmpeg/Web Audio decoding and resampling differ from NAudio/WDL, so matching PCM is the basis for numerical parity. The v3 uint16 header size limits encodable bars to 16,367; both ports enforce this rather than writing an overflowing header.

Run tests with `npm test` in this directory.
