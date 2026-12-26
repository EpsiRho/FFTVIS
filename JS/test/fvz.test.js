const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { AudioDecoder, AudioEncoder, FvzCodec, FvzFormat, Metadata, FrameBuilder } = require("..");

const close = (a,b,tol=1e-6) => assert.ok(Math.abs(a-b)<=tol,`${a} != ${b}`);
const channels = [[[0,.5,1],[1,0,.25],[.25,1,0]],[[1,.25,0],[0,1,.5],[.5,0,1]]];
test("v3 round trips across every quantization depth, delta, and codec", async()=>{
    for(let bits=4;bits<=16;bits++)for(const deltaEncoded of [false,true])for(const codec of [0,1,2]){
        if(codec===1&&!zlib.zstdCompressSync)continue;
        const md=new Metadata({numBands:3,frameRate:30,quantizeBits:bits,deltaEncoded,codec,bandEdges:[20,100,1000,10000]});
        const bytes=await FvzFormat.write(md,channels);
        const padded=Buffer.concat([Buffer.alloc(5),bytes,Buffer.alloc(2)]);
        const fv=await AudioDecoder.readFile(padded.subarray(5,5+bytes.length));
        assert.equal(fv.header.channels,2);assert.equal(fv.header.totalFrames,3);
        assert.deepEqual(fv.metadata.bandRange(20,300),[0,1]);
        for(let c=0;c<2;c++)for(let f=0;f<3;f++)for(let b=0;b<3;b++)
            close(fv.channels[c][f][b],channels[c][f][b],.5/((1<<bits)-1)+1e-7);
        close(fv.getFrameFromTime(1000/60,1)[0],.5);
        assert.equal(fv.getFrameFromTime(-100,999)[0],1);
    }
});
test("exact v3 layout: midpoint-to-even and independent stereo wrap", async()=>{
    const md=new Metadata({numBands:2,frameRate:60,quantizeBits:4,codec:0,deltaEncoded:true});
    const b=await FvzFormat.write(md,[[[.5,1],[0,0]],[[1,0],[0,1]]]);
    assert.equal(new DataView(b.buffer).getUint16(12,true),72);
    assert.deepEqual([...b.slice(76)],[8,15,15,0,248,241,241,15]);
    assert.throws(()=>AudioDecoder.readHeader(b.slice(0,50)),/Truncated/);
    await assert.rejects(AudioDecoder.readFile(b.slice(0,-1)),/Truncated/);
});
function v2(ct,q8,raw) {
    const header=Buffer.alloc(36);header.write("FFTVIS");header.writeInt32LE(2,8);header.writeUInt32LE(256,12);
    header.writeUInt16LE(1,16);header.writeUInt16LE(30,18);header.writeUInt32LE(3,20);header.writeUInt16LE(ct,28);header[32]=q8;
    if(ct&1){const compressed=zlib.zstdCompressSync(raw), length=Buffer.alloc(4);length.writeUInt32LE(compressed.length);return Buffer.concat([header,length,compressed]);}
    return Buffer.concat([header,raw]);
}
test("legacy unsigned, signed deltas and double deltas",async()=>{
    for(const compressed of [0,1]){
        if(compressed&&!zlib.zstdCompressSync)continue;
        for(const q8 of [0,1])for(const delta of [0,4]){
            const raw=Buffer.alloc(q8?3:6), max=q8?127:32767, end=q8?255:65535;
            [delta?-max:0,delta?max:Math.floor(end/2),delta?max:end].forEach((x,i)=>{
                if(q8)raw[i]=x; else raw.writeUInt16LE(x&65535,2*i);
            });
            const fv=await AudioDecoder.readFile(v2(2|delta|compressed,q8,raw));
            [0,.5,1].forEach((v,i)=>close(fv.frames[i][0],v,1/255));
        }
        for(const delta of [0,4]){
            const raw=Buffer.alloc(24);[0,.5,delta?.5:1].forEach((x,i)=>raw.writeDoubleLE(x,8*i));
            const fv=await AudioDecoder.readFile(v2(delta|compressed,0,raw));[0,.5,1].forEach((x,i)=>close(fv.frames[i][0],x));
        }
    }
});
test("FFT window, mappings, stereo duration, decay, cancellation and reusable destination",async()=>{
    const rate=8000;
    for(const binMap of [0,1,2]){
        const e=new AudioEncoder({fftResolution:256,fps:50,barCount:24,stereo:true,binMap,codec:FvzCodec.None,decayPerSecond:2,frequencyMax:-1});
        e.loadSamples([Float32Array.from({length:821},(_,i)=>Math.sin(i*2*Math.PI*500/rate)),new Float32Array(821)],rate);
        assert.ok(e.generateFrames());assert.equal(e.totalFrames,6);
        const fv=await AudioDecoder.readFile(await e.save());
        assert.equal(fv.header.bandEdges.length,25);assert.equal(fv.metadata.frequencyMax,4000);
        assert.ok(Math.max(...fv.channels[0][2])>.5);
        assert.ok(Math.max(...fv.channels[1][2])<.01);
        for(let f=1;f<e.totalFrames;f++)for(let b=0;b<24;b++)assert.ok(e.generatedChannels[0][f][b]>=e.generatedChannels[0][f-1][b]-.04-1e-9);
        const dest=new Float32Array(24);assert.equal(fv.getFrameFromTime(40,0,false,dest),dest);
        const signal=AbortSignal.abort();assert.throws(()=>e.generateFrames(null,signal));
    }
});
test("browser classic scripts load without Node globals",()=>{
    const vm=require("node:vm"), fs=require("node:fs");
    const ctx=vm.createContext({});
    for(const path of ["fvzDecoder.js","fvzEncoder.js"])vm.runInContext(fs.readFileSync(require.resolve("../"+path),"utf8"),ctx);
    assert.equal(vm.runInContext("new AudioEncoder({codec: 0}).options.codec",ctx),0);
});
