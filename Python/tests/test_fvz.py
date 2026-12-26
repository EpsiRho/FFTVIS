import importlib.util
import io
import struct
import unittest
import numpy as np
from fftvis import AudioDecoder, AudioEncoder, EncoderOptions, FvzFormat, Metadata

def codecs():
    yield 0
    if importlib.util.find_spec("zstandard"): yield 1
    if importlib.util.find_spec("brotli"): yield 2

class FvzTests(unittest.TestCase):
    def test_roundtrip(self):
        channels=np.array([[[0,.5,1],[1,0,.25],[.25,1,0]],[[1,.25,0],[0,1,.5],[.5,0,1]]])
        for bits in range(4,17):
            for delta in (False,True):
                for codec in codecs():
                    md=Metadata(num_bands=3,frame_rate=30,quantize_bits=bits,delta_encoded=delta,codec=codec,band_edges=np.array([20,100,1000,10000]))
                    raw=FvzFormat.write(md,channels)
                    stream=io.BytesIO(raw)
                    self.assertEqual(AudioDecoder.read_header(stream).channels,2)
                    self.assertEqual(stream.tell(),76)
                    fv=AudioDecoder.decode(raw)
                    np.testing.assert_allclose(fv.channels,channels,atol=.5/((1<<bits)-1)+1e-7,rtol=0)
                    self.assertEqual(fv.metadata.band_range(20,300),(0,1))
                    self.assertAlmostEqual(fv.get_frame_from_time(1000/60,1)[0],.5)
                    self.assertEqual(fv.get_frame_from_time(-100,999)[0],1)
    def test_layout(self):
        md=Metadata(num_bands=2,frame_rate=60,quantize_bits=4,codec=0,delta_encoded=True)
        raw=FvzFormat.write(md,[[[.5,1],[0,0]],[[1,0],[0,1]]])
        self.assertEqual(struct.unpack_from("<H",raw,12)[0],72)
        self.assertEqual(list(raw[76:]),[8,15,15,0,248,241,241,15])
        with self.assertRaises(ValueError): AudioDecoder.decode(raw[:-1])
        with self.assertRaises(ValueError): AudioDecoder.read_header(raw[:50])
    def test_legacy(self):
        for compressed in (0,1):
            if compressed and 1 not in list(codecs()): continue
            for quant in (0,2):
                for delta in (0,4):
                    for q8 in (False,True):
                        ct=compressed|quant|delta
                        h=bytearray(36)
                        struct.pack_into("<8siIHHIfH",h,0,b"FFTVIS\0\0",2,256,1,30,3,1.,ct)
                        h[32]=q8
                        if quant and delta:
                            m=127 if q8 else 32767
                            raw=struct.pack("<3b" if q8 else "<3h",-m,m,m)
                        elif quant:
                            m=255 if q8 else 65535
                            raw=struct.pack("<3B" if q8 else "<3H",0,m//2,m)
                        else:
                            raw=struct.pack("<3d",0,.5,.5 if delta else 1)
                        if compressed:
                            raw=FvzFormat.compress(raw,1)
                            raw=struct.pack("<I",len(raw))+raw
                        fv=AudioDecoder.decode(bytes(h)+raw)
                        np.testing.assert_allclose(fv.frames[:,0],[0,.5,1],atol=1/255)
    def test_fft(self):
        for mapping in (0,1,2):
            e=AudioEncoder(EncoderOptions(bar_count=24,fft_resolution=256,fps=50,bin_map=mapping,
                                          codec=0,stereo=True,decay_per_second=2,frequency_max=-1))
            pcm=np.stack([np.sin(np.arange(821)*2*np.pi*500/8000),np.zeros(821)])
            self.assertTrue(e.load_samples(pcm,8000))
            self.assertTrue(e.generate_frames())
            self.assertEqual(e.total_frames,6)
            fv=AudioDecoder.decode(e.save())
            self.assertEqual(len(fv.metadata.band_edges),25)
            self.assertGreater(fv.channels[0,2].max(),.5)
            self.assertLess(fv.channels[1,2].max(),.01)
            self.assertTrue(np.all(np.diff(e.generated_channels,axis=1)>=-.04-1e-9))
            dest=np.empty(24,np.float32)
            self.assertIs(fv.get_frame_from_time(40,0,False,dest),dest)

if __name__=="__main__":unittest.main()
