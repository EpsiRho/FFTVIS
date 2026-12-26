using FFTVIS;
using System.Text.Json;
var directory = args[0];
var action = args[1];
using var doc = JsonDocument.Parse(File.ReadAllText("tests/cases.json"));
foreach (var item in doc.RootElement.EnumerateArray())
{
    var name = item[0].GetString();
    var mapping = item[1].GetInt32();
    var bits = item[2].GetInt32();
    var delta = item[3].GetBoolean();
    var codec = item[4].GetInt32();
    // The original ZstdNet package ships its native library for Windows only.
    if (codec == 1 && !OperatingSystem.IsWindows()) continue;
    var encoder = new AudioEncoder(new EncoderOptions
    {
        BarCount = 32, FPS = 37, FFTResolution = 512, Stereo = true,
        BinMap = (SpectrogramMapping)mapping, QuantizeBits = bits, DeltaEncode = delta,
        Codec = (FvzCodec)codec, DecayPerSecond = 1.5, Smoothness = 1, FrequencyMax = -1
    });
    float[][] pcm = Enumerable.Range(0, 2).Select(c => Enumerable.Range(0, 3301)
        .Select(i => i < 2450 ? ((i * (c == 0 ? 37 : 61) + 13) % 257 - 128) / 256f : 0f).ToArray()).ToArray();
    encoder.LoadSamples(pcm, 8000);
    encoder.GenerateFrames();
    if (action == "write")
    {
        encoder.SaveToFile(Path.Combine(directory, $"cs-{name}.fvz"));
        continue;
    }
    var reference = encoder.GetGeneratedFrames();
    foreach (var lang in new[] { "js", "py", "cs" })
    {
        string file = Path.Combine(directory, $"{lang}-{name}.fvz");
        if (!File.Exists(file)) throw new FileNotFoundException(file);
        var fv = AudioDecoder.ReadFile(file);
        if (fv.metadata.TotalFrames != reference.metadata.TotalFrames || fv.metadata.Channels != 2 || fv.metadata.QuantizeBits != bits)
            throw new Exception($"Metadata mismatch: {file}");
        for (int b = 0; b < 33; b++)
            if (Math.Abs(fv.metadata.BandEdges[b] - reference.metadata.BandEdges[b]) > .001)
                throw new Exception($"Band edge mismatch: {file}");
        for (int c = 0; c < 2; c++)
            for (int f = 0; f < reference.metadata.TotalFrames; f++)
                for (int b = 0; b < 32; b++)
                    if (Math.Abs(fv.Channels[c][f][b] - reference.Channels[c][f][b]) > 1.0 / ((1 << bits) - 1) + 1e-7)
                        throw new Exception($"Frame mismatch: {file} ({c}, {f}, {b})");
    }
}
