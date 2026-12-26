// FFTVIS v2/v3 decoder. Also usable as a classic browser script.
const FvzCodec = Object.freeze({ None: 0, Zstd: 1, Brotli: 2 });
const SpectrogramMapping = Object.freeze({ Normalized: 0, Mel: 1, Log10: 2 });
const CompressionType = Object.freeze({ Uncompressed: 0, Zstd: 1, Quantize: 2, DeltaEncode: 4 });
const QuantizeLevel = Object.freeze({ Q16: 0, Q8: 1 });
const fvzBytes = x => {
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    throw new TypeError("Expected an ArrayBuffer or typed array");
};
const fvzView = x => { const b = fvzBytes(x); return new DataView(b.buffer, b.byteOffset, b.byteLength); };
const fvzRound = x => { const n = Math.floor(x); return x - n === 0.5 ? n + (n % 2) : Math.round(x); };
const fvzRequire = (ok, message) => { if (!ok) throw new Error(message); };
const fvzNodeZlib = () => typeof require === "function" && typeof process !== "undefined" && process.versions?.node ? require("node:zlib") : null;

class Metadata {
    constructor(fields = {}) {
        Object.assign(this, {
            magic: "FFTVIS", version: 3, fftResolution: 0, numBands: 0,
            frameRate: 0, totalFrames: 0, channels: 1, quantizeBits: 8,
            codec: FvzCodec.Brotli, deltaEncoded: true, maxAmplitude: 0,
            decayPerSecond: 0, sampleRate: 0, mapping: SpectrogramMapping.Normalized,
            dbFloor: 0, dbRange: 0, frequencyMin: 0, frequencyMax: 0,
            bandEdges: new Float32Array(0), legacyCompressionType: 0, legacyQuantize8: false,
        }, fields);
    }
    get duration() { return this.frameRate ? this.totalFrames / this.frameRate : 0; }
    bandRange(minHz, maxHz) {
        if (this.bandEdges.length !== this.numBands + 1) return [0, this.numBands];
        let start = this.numBands, end = 0;
        for (let r = 0; r < this.numBands; r++) {
            const centre = Math.sqrt(Math.max(this.bandEdges[r], 1e-3) * this.bandEdges[r + 1]);
            if (centre >= minHz && centre < maxHz) { start = Math.min(start, r); end = r + 1; }
        }
        return start >= end ? [0, 0] : [start, end];
    }
}

class FrequencyVisualizer {
    constructor(metadata, channels) { this.metadata = this.header = metadata; this.channels = channels; }
    get frames() { return this.channels[0]; }
    getFrameFromTime(timeMs, channel = 0, interpolate = true, destination) {
        return AudioDecoder.frameAt(this, timeMs, channel, interpolate, destination);
    }
}

class AudioDecoder {
    static CODEC_NONE = 0;
    static CODEC_ZSTD = 1;
    static CODEC_BROTLI = 2;
    static validateFormat(input) {
        const v = fvzView(input);
        if (v.byteLength < 12) return -1;
        if (String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset, 6)) !== "FFTVIS") return -1;
        return v.getInt32(8, true);
    }
    static parseHeaderV3(v) {
        fvzRequire(v.byteLength >= 60, "Truncated v3 header");
        const numBands = v.getUint16(20, true), headerSize = v.getUint16(12, true);
        fvzRequire(headerSize >= 60 && headerSize <= v.byteLength, "Invalid v3 header size");
        const bandEdges = new Float32Array(Math.min(numBands + 1, Math.floor((headerSize - 60) / 4)));
        for (let i = 0; i < bandEdges.length; i++) bandEdges[i] = v.getFloat32(60 + 4 * i, true);
        const md = new Metadata({
            version: 3, headerSize, channels: v.getUint8(14), quantizeBits: v.getUint8(15),
            fftResolution: v.getUint32(16, true), numBands, frameRate: v.getUint16(22, true),
            totalFrames: v.getUint32(24, true), sampleRate: v.getUint32(28, true),
            maxAmplitude: v.getFloat32(32, true), decayPerSecond: v.getFloat32(36, true),
            dbFloor: v.getFloat32(40, true), dbRange: v.getFloat32(44, true),
            frequencyMin: v.getFloat32(48, true), frequencyMax: v.getFloat32(52, true),
            codec: v.getUint8(56), deltaEncoded: !!(v.getUint8(57) & 1), mapping: v.getUint8(58), bandEdges,
        });
        fvzRequire(md.channels === 1 || md.channels === 2, "Invalid channel count");
        fvzRequire(md.quantizeBits >= 4 && md.quantizeBits <= 16, "Invalid quantize bits");
        fvzRequire(md.numBands > 0 && md.frameRate > 0, "Invalid band count or frame rate");
        return md;
    }
    static parseHeader(v) {
        fvzRequire(v.byteLength >= 36, "Truncated v2 header");
        const ct = v.getUint16(28, true), q8 = v.getUint8(32) !== 0;
        const md = new Metadata({
            version: 2, headerSize: 36, fftResolution: v.getUint32(12, true),
            numBands: v.getUint16(16, true), frameRate: v.getUint16(18, true),
            totalFrames: v.getUint32(20, true), maxAmplitude: v.getFloat32(24, true),
            compressionType: ct, quantizeLevel: q8, legacyCompressionType: ct, legacyQuantize8: q8,
            codec: ct & 1 ? FvzCodec.Zstd : FvzCodec.None, deltaEncoded: !!(ct & 4),
            quantizeBits: (ct & 2) && q8 ? 8 : 16,
        });
        fvzRequire(md.numBands > 0 && md.frameRate > 0, "Invalid band count or frame rate");
        return md;
    }
    static readHeader(input) {
        const version = this.validateFormat(input), v = fvzView(input);
        if (version === 3) return this.parseHeaderV3(v);
        if (version === 2) return this.parseHeader(v);
        throw new Error(`Unsupported file version: ${version}. Versions 2 and 3 are supported.`);
    }
    static async readFile(input, decompressors) {
        if (typeof input === "string") {
            fvzRequire(typeof require === "function", "Use an ArrayBuffer or Blob in browsers");
            input = await require("node:fs/promises").readFile(input);
        } else if (typeof Blob !== "undefined" && input instanceof Blob) input = await input.arrayBuffer();
        const bytes = fvzBytes(input), v = fvzView(bytes), md = this.readHeader(bytes);
        const codecs = typeof decompressors === "function" ? { zstd: decompressors } : (decompressors || {});
        const width = md.version === 3 ? (md.quantizeBits > 8 ? 2 : 1) :
            (md.compressionType & 2 ? (md.quantizeLevel ? 1 : 2) : 8);
        const expected = md.totalFrames * md.channels * md.numBands * width;
        fvzRequire(Number.isSafeInteger(expected) && expected <= (codecs.maxPayloadBytes ?? 512 * 1024 * 1024), "FVZ payload exceeds size limit");
        let payload = bytes.subarray(md.headerSize);
        if (md.version === 3 || md.codec !== FvzCodec.None) {
            fvzRequire(payload.length >= 4, "Missing payload length");
            const size = v.getUint32(md.headerSize, true);
            fvzRequire(size <= payload.length - 4, "Truncated FVZ payload");
            payload = payload.subarray(4, 4 + size);
        }
        const raw = await this.decompress(payload, md.codec, codecs, expected);
        fvzRequire(raw.length >= expected, "Truncated decoded FVZ payload");
        return md.version === 3 ? new FrequencyVisualizer(md, this.unpack(md, raw)) :
            new FrequencyVisualizer(md, [this.unpackV2(md, raw)]);
    }
    static decode(input, codecs) { return this.readFile(input, codecs); }
    static unpack(md, raw) {
        const { channels, numBands, totalFrames, quantizeBits, deltaEncoded } = md;
        const wide = quantizeBits > 8, mask = wide ? 65535 : 255;
        const scale = Math.fround(1 / ((1 << quantizeBits) - 1));
        const rawView = fvzView(raw), current = new Int32Array(channels * numBands);
        const out = Array.from({length: channels}, () => new Array(totalFrames));
        let p = 0;
        for (let f = 0; f < totalFrames; f++) for (let c = 0; c < channels; c++) {
            const frame = new Float32Array(numBands);
            for (let b = 0; b < numBands; b++) {
                let v = wide ? rawView.getUint16(p, true) : raw[p];
                p += wide ? 2 : 1;
                if (deltaEncoded) {
                    const k = c * numBands + b;
                    v = current[k] = (current[k] + v) & mask;
                }
                frame[b] = v * scale;
            }
            out[c][f] = frame;
        }
        return out;
    }
    static unpackV2(md, raw) {
        const { numBands: bands, totalFrames, compressionType: ct, quantizeLevel: q8 } = md;
        const quant = !!(ct & 2), delta = !!(ct & 4), v = fvzView(raw);
        const current = quant ? (q8 ? new Int8Array(bands) : new Int16Array(bands)) : new Float64Array(bands);
        const out = new Array(totalFrames);
        let p = 0;
        for (let f = 0; f < totalFrames; f++) {
            const frame = new Float32Array(bands);
            for (let b = 0; b < bands; b++) {
                let x;
                if (!quant) { x = v.getFloat64(p, true); p += 8; if (delta) x = current[b] += x; }
                else if (delta) {
                    current[b] += q8 ? v.getInt8(p) : v.getInt16(p, true);
                    p += q8 ? 1 : 2;
                    x = (current[b] / (q8 ? 127 : 32767) + 1) / 2;
                } else { x = q8 ? raw[p] / 255 : v.getUint16(p, true) / 65535; p += q8 ? 1 : 2; }
                frame[b] = x;
            }
            out[f] = frame;
        }
        return out;
    }
    static async decompress(bytes, codec, codecs = {}, expected) {
        if (codec === FvzCodec.None) return bytes;
        const name = codec === FvzCodec.Zstd ? "zstd" : codec === FvzCodec.Brotli ? "brotli" : null;
        fvzRequire(name, `Unknown codec ${codec}`);
        const d = codecs[name];
        if (d) return fvzBytes(await (typeof d === "function" ? d(bytes) : d.decompress(bytes)));
        const zlib = fvzNodeZlib(), options = expected == null ? {} : { maxOutputLength: Math.max(1, expected) };
        if (zlib && name === "brotli") return zlib.brotliDecompressSync(bytes, options);
        if (zlib?.zstdDecompressSync && name === "zstd") return zlib.zstdDecompressSync(bytes, options);
        if (typeof DecompressionStream !== "undefined") {
            let stream;
            try { stream = new DecompressionStream(name); } catch { /* unsupported format */ }
            if (stream) {
                const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
                const chunks = []; let size = 0;
                try {
                    for (;;) {
                        const {done, value} = await reader.read(); if (done) break;
                        size += value.length;
                        if (expected != null && size > expected) throw new Error("FVZ payload exceeds declared size");
                        chunks.push(value);
                    }
                } catch (error) { await reader.cancel().catch(() => {}); throw error; }
                const out = new Uint8Array(size); let pos = 0;
                for (const chunk of chunks) { out.set(chunk, pos); pos += chunk.length; }
                return out;
            }
        }
        throw new Error(`Pass a ${name} decompressor for this runtime`);
    }
    static frameAt(fv, timeMs, channel = 0, interpolate = true, destination) {
        fvzRequire(Number.isFinite(timeMs), "Playback time must be finite");
        const channels = fv.channels || [fv.frames];
        const frames = channels[Math.min(Math.max(Math.trunc(channel), 0), channels.length - 1)];
        const out = destination || new Float32Array(fv.header.numBands);
        fvzRequire(out.length >= fv.header.numBands, "Destination too short");
        if (!frames.length) { out.fill(0); return out; }
        const exact = Math.max(0, timeMs * fv.header.frameRate / 1000), last = frames.length - 1;
        if (!interpolate) { out.set(frames[Math.min(fvzRound(exact), last)]); return out; }
        const a = Math.min(Math.floor(exact), last), b = Math.min(a + 1, last), t = Math.fround(exact - Math.floor(exact));
        for (let i = 0; i < fv.header.numBands; i++) out[i] = frames[a][i] + Math.fround(Math.fround(frames[b][i] - frames[a][i]) * t);
        return out;
    }
}
if (typeof module !== "undefined") module.exports = {
    AudioDecoder, FrequencyVisualizer, Metadata, FvzCodec, SpectrogramMapping, CompressionType, QuantizeLevel,
    fvzBytes, fvzView, fvzRound, fvzRequire, fvzNodeZlib,
};
