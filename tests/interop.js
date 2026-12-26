// Produce and verify language-neutral fixtures. No media files required.
const fs = require("node:fs");
const path = require("node:path");
const {AudioEncoder, AudioDecoder} = require("../JS");
const cases = JSON.parse(fs.readFileSync(path.join(__dirname,"cases.json")));
const dir = process.argv[2], action = process.argv[3];
(async()=>{
    for(const [name, mapping, bits, delta, codec] of cases){
        const e=new AudioEncoder({barCount:32,fps:37,fftResolution:512,stereo:true,binMap:mapping,quantizeBits:bits,deltaEncode:delta,codec,decayPerSecond:1.5,smoothness:1,frequencyMax:-1});
        const pcm=[0,1].map(c=>Float32Array.from({length:3301},(_,i)=>i<2450?(((i*(c?61:37)+13)%257)-128)/256:0));
        e.loadSamples(pcm,8000);e.generateFrames();
        if(action==="write")fs.writeFileSync(path.join(dir,`js-${name}.fvz`),await e.save());
        else {
            const ref=e.getGeneratedFrames();
            for(const lang of ["js","py","cs"]){
                const p=path.join(dir,`${lang}-${name}.fvz`);
                if(!fs.existsSync(p))continue;
                const fv=await AudioDecoder.readFile(fs.readFileSync(p));
                if(fv.header.totalFrames!==ref.header.totalFrames||fv.header.channels!==2||fv.header.quantizeBits!==bits)throw Error("Metadata mismatch");
                for(let b=0;b<33;b++)if(Math.abs(fv.header.bandEdges[b]-ref.header.bandEdges[b])>0.001)throw Error("Band edge mismatch");
                for(let c=0;c<2;c++)for(let f=0;f<ref.frames.length;f++)for(let b=0;b<32;b++)
                    if(Math.abs(fv.channels[c][f][b]-ref.channels[c][f][b])>1/((1<<bits)-1)+1e-7)throw Error(`Frame mismatch ${p} ${c} ${f} ${b}`);
            }
        }
    }
})().catch(e=>{console.error(e);process.exitCode=1;});
