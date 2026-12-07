"""Offline Kokoro v1.0 worker. Input is UTF-8 text on stdin; output is PCM WAV."""
import re
import sys
import wave
from pathlib import Path

import numpy as np
import sherpa_onnx as sherpa

# Speaker indices apply only to sherpa's pinned v1.0 model bundle.
SPEAKERS = {"bm_daniel": 24, "bm_fable": 25, "bm_george": 26, "bm_lewis": 27}


def main():
    directory, voice, rate, output = sys.argv[1:]
    root = Path(directory)
    text = sys.stdin.buffer.read(16001).decode("utf-8").strip()
    speed = float(rate)
    if not text or len(text) > 4000 or not 0.5 <= speed <= 1.5:
        raise ValueError("Invalid synthesis input")
    kokoro = sherpa.OfflineTtsKokoroModelConfig(
        model=str(root / "model.onnx"), voices=str(root / "voices.bin"),
        tokens=str(root / "tokens.txt"), data_dir=str(root / "espeak-ng-data"),
        lexicon=str(root / "lexicon-gb-en.txt"), lang="en",
    )
    model = sherpa.OfflineTtsModelConfig(kokoro=kokoro, num_threads=2, provider="cpu")
    engine = sherpa.OfflineTts(sherpa.OfflineTtsConfig(model=model, max_num_sentences=1))
    if engine.num_speakers not in (53, 54) or engine.sample_rate != 24000:
        raise ValueError("Unexpected Kokoro model")
    frames = 0
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, engine.sample_rate, 0, "NONE", "PCM"))
        for index, sentence in enumerate(re.split(r"(?<=[.!?])\s+(?=[A-Z])|\n+", text)):
            audio = engine.generate(sentence, sid=SPEAKERS[voice], speed=speed)
            samples = np.asarray(audio.samples, dtype=np.float32)
            if not samples.size or not np.isfinite(samples).all():
                raise ValueError("Invalid generated audio")
            pause = round(engine.sample_rate * 0.23) if index else 0
            frames += samples.size + pause
            if frames * 2 > 48_000_000:
                raise ValueError("Speech output exceeds limit")
            wav.writeframesraw(bytes(pause * 2))
            wav.writeframesraw((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


if __name__ == "__main__":
    main()
