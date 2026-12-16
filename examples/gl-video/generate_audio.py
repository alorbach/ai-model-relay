"""Generate the demo loop with only the Python standard library."""
import math
import struct
import wave
from pathlib import Path

RATE = 48000
DURATION = 10


def main():
    path = Path(__file__).with_name('demo.wav')
    with wave.open(str(path), 'wb') as wav:
        wav.setparams((1, 2, RATE, RATE * DURATION, 'NONE', 'not compressed'))
        frames = bytearray()
        for i in range(RATE * DURATION):
            t = i / RATE
            beat = (t % 0.5)
            kick = math.exp(-beat * 12) * math.sin(2 * math.pi * (55 * beat + 18 * (1 - math.exp(-beat * 25)) / 25))
            pad = (math.sin(2 * math.pi * 110 * t) + math.sin(2 * math.pi * 165 * t)) * 0.08
            # Fade loop boundary to prevent clicks.
            fade = min(1.0, t * 10, (DURATION - t) * 10)
            value = max(-1, min(1, (0.55 * kick + pad) * fade))
            frames.extend(struct.pack('<h', int(value * 32767)))
        wav.writeframes(frames)
    print(path)


if __name__ == '__main__':
    main()
