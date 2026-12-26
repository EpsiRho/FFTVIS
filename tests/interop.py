"""Generate shared fixtures and verify files from JS/Python/C#."""
from pathlib import Path
import importlib.util
import json
import sys
import numpy as np
from fftvis import AudioEncoder, AudioDecoder, EncoderOptions

cases = json.loads(Path(__file__).with_name("cases.json").read_text())
directory, action = Path(sys.argv[1]), sys.argv[2]
for name, mapping, bits, delta, codec in cases:
    if codec == 1 and not importlib.util.find_spec("zstandard") or codec == 2 and not importlib.util.find_spec("brotli"):
        print(f"Skipping {name}: codec dependency unavailable")
        continue
    e = AudioEncoder(EncoderOptions(bar_count=32, fps=37, fft_resolution=512, stereo=True, bin_map=mapping,
                                    quantize_bits=bits, delta_encode=delta, codec=codec, decay_per_second=1.5,
                                    smoothness=1, frequency_max=-1))
    i = np.arange(3301)
    pcm = np.stack([np.where(i<2450, ((i*(61 if c else 37)+13)%257-128)/256, 0) for c in (0,1)])
    e.load_samples(pcm, 8000)
    e.generate_frames()
    if action == "write":
        (directory/f"py-{name}.fvz").write_bytes(e.save())
    else:
        ref = e.get_generated_frames()
        for lang in ("js","py","cs"):
            p = directory/f"{lang}-{name}.fvz"
            if not p.exists():
                continue
            fv = AudioDecoder.read_file(p)
            assert fv.channels.shape == ref.channels.shape
            assert fv.metadata.quantize_bits == bits
            np.testing.assert_allclose(fv.metadata.band_edges,ref.metadata.band_edges,atol=.001,rtol=0)
            np.testing.assert_allclose(fv.channels,ref.channels,atol=1/((1<<bits)-1)+1e-7,rtol=0,err_msg=str(p))
