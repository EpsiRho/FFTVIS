// FFTVIS v3 encoder. In browsers, load fvzDecoder.js first.
const { EncoderOptions, FrameBuilder, FvzFormat, AudioEncoder } = (({ Metadata, FrequencyVisualizer, AudioDecoder, FvzCodec, SpectrogramMapping,
        fvzBytes, fvzView, fvzRound, fvzRequire, fvzNodeZlib }) => {

    // C# header size is uint16: 60 + 4*(bands + 1) must fit.
    class EncoderOptions {
        constructor(options = {}) {
            Object.assign(this, { barCount: 64, dbFloor: -80, dbRange: 90, frequencyMin: 20,
                frequencyMax: 20000, smoothness: 0, binMap: SpectrogramMapping.Normalized,
                fftResolution: 4096, fps: 60, stereo: false, targetSampleRate: 0,
                quantizeBits: 8, deltaEncode: true, codec: FvzCodec.Brotli,
                compressionLevel: -1, decayPerSecond: 0, maxThreads: 0 }, options);
            this.validate();
        }
        validate() {
            const integer = (x, low, high) => Number.isInteger(x) && x >= low && x <= high;
            fvzRequire(integer(this.barCount, 1, 16367), "barCount must be 1–16367");
            fvzRequire(integer(this.fps, 1, 65535), "fps must be 1–65535");
            fvzRequire(integer(this.fftResolution, 256, 2 ** 30) && (this.fftResolution & (this.fftResolution - 1)) === 0, "FFT resolution must be a power of two >= 256");
            fvzRequire(Number.isFinite(this.dbFloor) && Number.isFinite(this.dbRange) && this.dbRange > 0, "Invalid dB range");
            fvzRequire(Number.isFinite(this.frequencyMin) && Number.isFinite(this.frequencyMax) && this.frequencyMin > 0 && (this.frequencyMax === -1 || this.frequencyMax > this.frequencyMin), "Invalid frequency range");
            fvzRequire(integer(this.smoothness, 0, Number.MAX_SAFE_INTEGER), "Invalid smoothness");
            fvzRequire(integer(this.quantizeBits, 4, 16), "quantizeBits must be 4–16");
            fvzRequire(Number.isFinite(this.decayPerSecond) && this.decayPerSecond >= 0, "Invalid decay");
            fvzRequire(integer(this.targetSampleRate, 0, 0xffffffff), "Invalid target sample rate");
            fvzRequire([0,1,2].includes(this.codec) && [0,1,2].includes(this.binMap), "Invalid codec or mapping");
            fvzRequire(Number.isInteger(this.compressionLevel), "Invalid compression level");
        }
    }
    const clamp = x => Math.max(0, Math.min(1, x));
    function hermite(t, t0, p0, m0, t1, p1, m1) {
        const dt = t1 - t0, h = (t - t0) / dt, h2 = h*h, h3 = h2*h;
        return (2*h3-3*h2+1)*p0 + (h3-2*h2+h)*dt*m0 + (-2*h3+3*h2)*p1 + (h3-h2)*dt*m1;
    }
    function triEase(t) {
        const l = .40, h = .95, w = .02;
        if (t <= 0 || t >= 1) return clamp(t);
        if (t < l-w) return .5 * Math.sqrt(t/l);
        if (t < l+w) return hermite(t,l-w,.5*Math.sqrt((l-w)/l),.25*Math.pow((l-w)/l,-.5)/l,
            l+w,.5+w/(h-l)*.4,.4/(h-l));
        if (t < h-w) return .5+(t-l)/(h-l)*.4;
        if (t < h+w) return hermite(t,h-w,.5+(h-w-l)/(h-l)*.4,.4/(h-l),
            h+w,.9+.1*Math.pow(w/(1-h),.9),.09*Math.pow(w/(1-h),-.1)/(1-h));
        return .9+.1*Math.pow((t-h)/(1-h),.9);
    }
    function lowerBand(edges, f) {
        let lo = 0, hi = edges.length;
        while (lo < hi) { const m = Math.floor((lo+hi)/2); if (edges[m] <= f) lo = m+1; else hi = m; }
        return lo-1;
    }
    class FrameBuilder {
        constructor(options = {}) { this.options = new EncoderOptions(options); this.rate = 0; this.maxMagnitude = 0; }
        prepare(rate) {
            if (this.rate === rate) return;
            const o = this.options, n = o.fftResolution, rows = o.barCount;
            fvzRequire(Number.isInteger(rate) && rate > 0, "Invalid sample rate");
            const min = o.frequencyMin, max = o.frequencyMax === -1 ? rate/2 : Math.min(o.frequencyMax, rate/2);
            fvzRequire(max > min, "Frequency minimum must be below Nyquist");
            const mel = o.binMap === SpectrogramMapping.Mel;
            let searchEdges;
            if (mel) {
                const toMel = f => 2595*Math.log10(1+f/700), inv = m => 700*(10**(m/2595)-1);
                const start = toMel(min), step = (toMel(max)-start)/(rows+1);
                searchEdges = Float64Array.from({length:rows+2}, (_,i)=>inv(start+i*step));
                this.edges = Float64Array.from({length:rows+1}, (_,i)=>inv(start+(i+.5)*step));
            } else {
                const start = Math.log10(min), span = Math.log10(max)-start;
                this.edges = searchEdges = Float64Array.from({length:rows+1}, (_,i)=>10**(start+span*(o.binMap===0?triEase(i/rows):i/rows)));
            }
            this.bins = []; this.count = new Float64Array(rows);
            for (let b=1;b<=n/2;b++) {
                const f=b*rate/n;
                if (f < (mel?min:searchEdges[0]) || f >= (mel?max:searchEdges[searchEdges.length-1])) continue;
                const k=lowerBand(searchEdges,f);
                if (mel) {
                    if(k<=0 || k>=searchEdges.length-1) continue;
                    const t=(searchEdges[k+1]-f)/(searchEdges[k+1]-searchEdges[k]);
                    if(t<0) continue;
                    this.bins.push([b,k-1,t]); this.count[k-1]++;
                } else {
                    const t=(f-searchEdges[k])/(searchEdges[k+1]-searchEdges[k]);
                    this.bins.push([b,k,t]); this.count[k]+=1-t; if(k+1<rows)this.count[k+1]+=t;
                }
            }
            // Reuse all FFT workspace and precompute bit reversal and twiddles.
            this.window = Float64Array.from({length:n},(_,i)=>.5-.5*Math.cos(i*(2*Math.PI/(n-1))));
            this.re = new Float64Array(n); this.im = new Float64Array(n);
            this.reverse = new Uint32Array(n);
            for(let i=1;i<n;i++) this.reverse[i]=(this.reverse[i>>1]>>1)|((i&1)?n/2:0);
            this.cos=Float64Array.from({length:n/2},(_,i)=>Math.cos(-2*Math.PI*i/n));
            this.sin=Float64Array.from({length:n/2},(_,i)=>Math.sin(-2*Math.PI*i/n));
            this.rate=rate;
        }
        getBandEdges(rate) { this.prepare(rate); return this.edges.slice(); }
        processData(samples, rate) {
            this.prepare(rate);
            const o=this.options, n=o.fftResolution, rows=o.barCount, mel=o.binMap===1, re=this.re, im=this.im;
            let sum=0;
            for(let i=0;i<n;i++) { const v=Math.fround(samples[i]??0); re[i]=Number.isFinite(v)?v:0; sum+=re[i]; }
            const mean=sum/n;
            for(let i=0;i<n;i++)re[i]=(re[i]-mean)*this.window[i];
            for(let i=0;i<n;i++){const j=this.reverse[i];if(j>i){const v=re[i];re[i]=re[j];re[j]=v;}}
            im.fill(0);
            for(let size=2;size<=n;size*=2){
                const half=size/2, stride=n/size;
                for(let i=0;i<n;i+=size)for(let j=0;j<half;j++){
                    const a=i+j,b=a+half,k=j*stride,c=this.cos[k],s=this.sin[k];
                    const r=re[b]*c-im[b]*s, x=re[b]*s+im[b]*c;
                    re[b]=re[a]-r; im[b]=im[a]-x; re[a]+=r; im[a]+=x;
                }
            }
            const power=new Float64Array(rows);
            for(const [b,k,t] of this.bins){
                const mag=2*Math.hypot(re[b],im[b])/n, e=Number.isFinite(mag)?mag*mag:0;
                if(mel)power[k]+=e*t;
                else {power[k]+=e*(1-t);if(k+1<rows)power[k+1]+=e*t;}
            }
            const frame=Float64Array.from(power,(p,r)=>{
                if(!this.count[r])return 0;
                const rms=Math.sqrt(p/this.count[r])*Math.sqrt(this.count[r]);
                const db=clamp((20*Math.log10(rms+1e-20)-o.dbFloor)/o.dbRange);
                return mel?db:1/(1+Math.exp(-15*(db-.4)));
            });
            const out=new Float64Array(rows);
            for(let r=0;r<rows;r++){
                let sum=0, a=Math.max(0,r-o.smoothness), b=Math.min(rows-1,r+o.smoothness);
                for(let i=a;i<=b;i++)sum+=frame[i];
                out[r]=sum/(b-a+1);this.maxMagnitude=Math.max(this.maxMagnitude,out[r]);
            }
            return out;
        }
    }

    class FvzFormat {
        static CurrentVersion=3;
        static pack(md, channels) {
            const bands=md.numBands, frames=channels[0]?.length, chs=channels.length, bits=md.quantizeBits;
            fvzRequire(Number.isInteger(bits)&&bits>=4&&bits<=16,"Invalid quantize bits");
            fvzRequire(Number.isInteger(bands)&&bands>=1&&bands<=16367&&[1,2].includes(chs)&&channels.every(c=>c.length===frames),"Invalid channel/frame shape");
            const wide=bits>8, levels=(1<<bits)-1, prev=new Int32Array(chs*bands);
            const out=new Uint8Array(frames*chs*bands*(wide?2:1)), v=fvzView(out);
            let p=0;
            for(let f=0;f<frames;f++)for(let c=0;c<chs;c++){
                const frame=channels[c][f];fvzRequire(frame.length===bands,"Invalid band count");
                for(let b=0;b<bands;b++){
                    fvzRequire(Number.isFinite(frame[b]),"Non-finite frame value");
                    const q=fvzRound(clamp(frame[b])*levels), k=c*bands+b, x=md.deltaEncoded?q-prev[k]:q;
                    prev[k]=q;if(wide){v.setUint16(p,x,true);p+=2;}else out[p++]=x;
                }
            }
            return out;
        }
        static async compress(bytes, codec, level=-1, compressors={}) {
            if(codec===0)return bytes;
            const name=codec===1?"zstd":codec===2?"brotli":null;
            fvzRequire(name,"Unknown codec");
            const quality=name==="brotli"?(level<0?5:Math.min(11,Math.max(0,level))):(level<0?19:Math.min(22,Math.max(1,level)));
            const custom=compressors[name];
            if(custom)return fvzBytes(await (typeof custom==="function"?custom(bytes,quality):custom.compress(bytes,quality)));
            const z=fvzNodeZlib();
            if(z&&name==="brotli")return z.brotliCompressSync(bytes,{params:{[z.constants.BROTLI_PARAM_QUALITY]:quality,[z.constants.BROTLI_PARAM_LGWIN]:24}});
            if(z?.zstdCompressSync&&name==="zstd")return z.zstdCompressSync(bytes,{params:{[z.constants.ZSTD_c_compressionLevel]:quality}});
            // Browser CompressionStream does not expose compression level.
            if(typeof CompressionStream!=="undefined"&&level<0){
                let stream;try{stream=new CompressionStream(name);}catch{/* unsupported */}
                if(stream)return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
            }
            throw new Error(`Pass a ${name} compressor for this runtime (or use codec None)`);
        }
        static async write(metadata,channels,compressionLevel=-1,compressors={}) {
            const md=new Metadata({...metadata,version:3,channels:channels.length,totalFrames:channels[0]?.length});
            const raw=this.pack(md,channels), payload=await this.compress(raw,md.codec,compressionLevel,compressors);
            fvzRequire(Number.isInteger(md.frameRate)&&md.frameRate>=1&&md.frameRate<=65535,"Invalid frame rate");
            const hs=60+4*(md.numBands+1), bytes=new Uint8Array(hs+4+payload.length), v=fvzView(bytes);
            bytes.set([70,70,84,86,73,83,0,0]); v.setInt32(8,3,true);v.setUint16(12,hs,true);
            v.setUint8(14,md.channels);v.setUint8(15,md.quantizeBits);v.setUint32(16,md.fftResolution,true);
            v.setUint16(20,md.numBands,true);v.setUint16(22,md.frameRate,true);v.setUint32(24,md.totalFrames,true);v.setUint32(28,md.sampleRate,true);
            ["maxAmplitude","decayPerSecond","dbFloor","dbRange","frequencyMin","frequencyMax"].forEach((k,i)=>v.setFloat32(32+4*i,md[k],true));
            v.setUint8(56,md.codec);v.setUint8(57,md.deltaEncoded?1:0);v.setUint8(58,md.mapping);
            for(let i=0;i<=md.numBands;i++)v.setFloat32(60+4*i,md.bandEdges[i]??0,true);
            v.setUint32(hs,payload.length,true);bytes.set(payload,hs+4);return bytes;
        }
        static read(input, codecs) { return AudioDecoder.readFile(input,codecs); }
        static unpack(md,raw) { return AudioDecoder.unpack(md,raw); }
        static decompress(bytes,codec,codecs) { return AudioDecoder.decompress(bytes,codec,codecs); }
    }

    class AudioEncoder {
        constructor(options={}) { this.options=new EncoderOptions(options);this.audio=[];this.generatedChannels=[];this.sampleRate=0;this.maxAmplitude=0;this.bandEdges=[]; }
        get generatedFrames(){return this.generatedChannels[0]??[];}
        get totalFrames(){return this.generatedFrames.length;}
        get barCount(){return this.options.barCount;}
        get fps(){return this.options.fps;}
        get fftResolution(){return this.options.fftResolution;}
        loadSamples(channels,sampleRate){
            if(!channels.length||!channels[0].length||!Number.isInteger(sampleRate)||sampleRate<=0)return false;
            fvzRequire(channels.every(c=>c.length===channels[0].length),"PCM channels must have equal length");
            const pcm=channels.map(c=>Float32Array.from(c));
            if(this.options.stereo&&pcm.length>=2)this.audio=pcm.slice(0,2);
            else if(pcm.length===1)this.audio=pcm;
            else this.audio=[Float32Array.from(pcm[0],(_,i)=>{let sum=0;for(const c of pcm)sum=Math.fround(sum+c[i]);return sum/pcm.length;})];
            this.sampleRate=sampleRate;this.generatedChannels=[];this.bandEdges=[];this.maxAmplitude=0;return true;
        }
        loadAudioBuffer(buffer){return this.loadSamples(Array.from({length:buffer.numberOfChannels},(_,i)=>buffer.getChannelData(i)),buffer.sampleRate);}
        async loadAudio(input,targetSampleRate=this.options.targetSampleRate){
            fvzRequire(Number.isInteger(targetSampleRate)&&targetSampleRate>=0,"Invalid target sample rate");
            if(typeof input==="string"&&typeof require==="function"){
                const {execFile}=require("node:child_process"), {promisify}=require("node:util"), run=promisify(execFile);
                const probe=await run("ffprobe",["-v","error","-select_streams","a:0","-show_entries","stream=sample_rate,channels","-of","json",input]);
                const info=JSON.parse(probe.stdout).streams[0];fvzRequire(info,"No audio stream");
                const rate=targetSampleRate||Number(info.sample_rate), count=Number(info.channels);
                const {stdout}=await run("ffmpeg",["-v","error","-i",input,"-map","0:a:0","-ar",String(rate),"-f","f32le","-acodec","pcm_f32le","pipe:1"],{encoding:"buffer",maxBuffer:512*1024*1024});
                const v=fvzView(stdout), n=Math.floor(v.byteLength/(count*4));
                return this.loadSamples(Array.from({length:count},(_,c)=>Float32Array.from({length:n},(_,i)=>v.getFloat32((i*count+c)*4,true))),rate);
            }
            if(input?.getChannelData)return this.loadAudioBuffer(input);
            const bytes=typeof Blob!=="undefined"&&input instanceof Blob?await input.arrayBuffer():fvzBytes(input).slice().buffer;
            fvzRequire(typeof AudioContext!=="undefined","Use a file path with FFmpeg in Node or loadSamples");
            const context=new AudioContext(targetSampleRate?{sampleRate:targetSampleRate}:{});
            try{return this.loadAudioBuffer(await context.decodeAudioData(bytes));}finally{await context.close();}
        }
        generateFrames(progress,signal){
            if(!this.audio.length)return false;
            const o=this.options,n=o.fftResolution,hop=this.sampleRate/o.fps,total=Math.ceil(this.audio[0].length/hop);
            const builder=new FrameBuilder(o), window=new Float32Array(n), result=[];let done=0;
            for(const audio of this.audio){
                const frames=[];const held=new Float64Array(o.barCount);
                for(let i=0;i<total;i++){
                    if(signal?.aborted)throw signal.reason??new Error("Aborted");
                    const start=fvzRound(i*hop)-n/2,from=Math.max(0,start),to=Math.min(audio.length,start+n);
                    window.fill(0);if(to>from)window.set(audio.subarray(from,to),from-start);
                    const frame=builder.processData(window,this.sampleRate);
                    if(o.decayPerSecond>0)for(let b=0;b<frame.length;b++)frame[b]=held[b]=Math.max(frame[b],held[b]-o.decayPerSecond/o.fps);
                    frames.push(frame);done++;if(progress&&(done%512===0||done===total*this.audio.length))progress(done/(total*this.audio.length));
                }
                result.push(frames);
            }
            this.generatedChannels=result;this.maxAmplitude=Math.fround(builder.maxMagnitude);this.bandEdges=builder.getBandEdges(this.sampleRate);return true;
        }
        buildMetadata(){
            const o=this.options;return new Metadata({fftResolution:o.fftResolution,numBands:o.barCount,frameRate:o.fps,totalFrames:this.totalFrames,
                channels:Math.max(1,this.generatedChannels.length),quantizeBits:o.quantizeBits,codec:o.codec,deltaEncoded:o.deltaEncode,
                maxAmplitude:this.maxAmplitude,decayPerSecond:Math.fround(o.decayPerSecond),sampleRate:this.sampleRate,mapping:o.binMap,
                dbFloor:Math.fround(o.dbFloor),dbRange:Math.fround(o.dbRange),frequencyMin:Math.fround(o.frequencyMin),
                frequencyMax:Math.fround(o.frequencyMax===-1?this.sampleRate/2:o.frequencyMax),bandEdges:Float32Array.from(this.bandEdges)});
        }
        getGeneratedFrames(){if(!this.totalFrames)return null;const md=this.buildMetadata();return new FrequencyVisualizer(md,FvzFormat.unpack(md,FvzFormat.pack(md,this.generatedChannels)));}
        async save(compressors){fvzRequire(this.totalFrames>0,"Generate frames first");return FvzFormat.write(this.buildMetadata(),this.generatedChannels,this.options.compressionLevel,compressors);}
        saveFileToMemory(compressors){return this.save(compressors);}
        async saveToFile(path,compressors){if(!this.totalFrames)return false;if(!path.toLowerCase().endsWith(".fvz"))path+=".fvz";await require("node:fs/promises").writeFile(path,await this.save(compressors));return true;}
    }
    return { EncoderOptions, FrameBuilder, FvzFormat, AudioEncoder };
})(typeof module !== "undefined" && module.exports ? require("./fvzDecoder.js") : { Metadata, FrequencyVisualizer, AudioDecoder, FvzCodec, SpectrogramMapping, fvzBytes, fvzView, fvzRound, fvzRequire, fvzNodeZlib });
if(typeof module!=="undefined")module.exports={ EncoderOptions, FrameBuilder, FvzFormat, AudioEncoder };
