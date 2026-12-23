#!/usr/bin/env python3
"""Independent BMP pixel/alpha/profile qualification; Pillow is test-only."""
import struct
import sys
from pathlib import Path

from PIL import Image


def profile(data):
    if struct.unpack_from("<I", data, 14)[0] != 124:
        return None
    if struct.unpack_from("<I", data, 70)[0] != 0x4d424544:
        return None
    start, size = struct.unpack_from("<II", data, 126)
    return data[14 + start:14 + start + size]


fixtures, prepared = map(Path, sys.argv[1:])
count = 0
for path in sorted(prepared.glob("*.bmp")):
    source = fixtures / path.name
    with Image.open(source) as before, Image.open(path) as after:
        assert (after.size, after.mode) == (before.size, before.mode), path.name
        assert after.convert("RGBA").tobytes() == before.convert("RGBA").tobytes(), path.name
        assert after.info.get("dpi") == before.info.get("dpi"), path.name
    assert profile(path.read_bytes()) == profile(source.read_bytes()), path.name
    count += 1
assert count > 0, "No BMP qualification output"
print(f"Qualified {count} BMP fixtures with independent Pillow decoding and ICC equality.")
