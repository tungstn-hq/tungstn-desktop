#!/usr/bin/env python3
"""Synthetic TIFF/BMP corpus. Development only: Pillow, libtiff tools and vips.

Run after generate-image-upload-fixtures.mjs. No user images are read. All
metadata uses PRIVATE sentinels; color profiles come from the existing corpus.
"""
import struct
import subprocess
import tempfile
import sys
from pathlib import Path

from PIL import Image, TiffImagePlugin

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "crates/tungstn-image-upload/tests/fixtures"
ICC = Image.open(FIXTURES / "private.tiff").info["icc_profile"]
XMP = b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:creator="PRIVATE-TIFF-XMP"/></rdf:RDF></x:xmpmeta>'


def metadata(orientation=1):
    info = TiffImagePlugin.ImageFileDirectory_v2()
    for tag, value in {270: "PRIVATE-DESCRIPTION", 271: "PRIVATE-CAMERA",
                       272: "PRIVATE-MODEL", 305: "PRIVATE-SOFTWARE",
                       306: "2026:01:02 03:04:05", 315: "PRIVATE-AUTHOR",
                       33432: "PRIVATE-COPYRIGHT", 274: orientation}.items():
        info[tag] = value
    for tag, value in {700: XMP, 33723: b"PRIVATE-IPTC", 34377: b"PRIVATE-PHOTOSHOP",
                       52545: b"PRIVATE-C2PA"}.items():
        info.tagtype[tag] = 1 if tag == 700 else 7
        info[tag] = value
    return info


def tiff(name, image, compression="raw", **options):
    info = metadata(options.pop("orientation", 1))
    if image.mode == "CMYK":
        info[337] = "PRIVATE-PRINTER"
    image.save(FIXTURES / name, format="TIFF", compression=compression,
               tiffinfo=info, **options)


def command(*args):
    subprocess.run([str(arg) for arg in args], check=True, capture_output=True)


rgb = Image.new("RGB", (24, 16))
rgb.putdata([(x * 10, y * 15, (x + y) * 6) for y in range(16) for x in range(24)])
for name, compression in [("tiff-uncompressed.tiff", "raw"), ("tiff-lzw.tiff", "tiff_lzw"),
                           ("tiff-deflate.tiff", "tiff_adobe_deflate"),
                           ("tiff-packbits.tiff", "packbits")]:
    tiff(name, rgb, compression, icc_profile=ICC)
rgba = rgb.convert("RGBA")
rgba.putalpha(Image.frombytes("L", rgb.size, bytes([128, 255] * 192)))
tiff("tiff-alpha.tiff", rgba, "tiff_lzw", icc_profile=ICC)
tiff("tiff-cmyk.tiff", rgb.convert("CMYK"), "tiff_lzw")
tiff("tiff-palette.tiff", rgb.quantize(colors=16), "tiff_lzw")
gray16 = Image.frombytes("I;16", rgb.size, struct.pack("<384H", *[n * 157 for n in range(384)]))
tiff("tiff-16bit.tiff", gray16, "tiff_adobe_deflate")
bilevel = rgb.convert("L").point(lambda v: 255 if v > 128 else 0, "1")
for name, compression in [("tiff-ccitt.tiff", "tiff_ccitt"), ("tiff-group3.tiff", "group3"),
                           ("tiff-group4.tiff", "group4")]:
    tiff(name, bilevel, compression)
for orientation in range(1, 9):
    tiff(f"orientation-{orientation}.tiff", rgb, "tiff_lzw", orientation=orientation)

source = FIXTURES / "tiff-uncompressed.tiff"
command("tiffcp", "-B", "-c", "none", source, FIXTURES / "tiff-big-endian.tiff")
command("tiffcp", "-c", "lzw:2", "-r", "5", source, FIXTURES / "tiff-predictor-strips.tiff")
command("tiffcp", "-p", "separate", "-c", "none", source, FIXTURES / "tiff-planar.tiff")
command("tiffcp", "-t", "-w", "16", "-l", "16", "-c", "zip:2", source, FIXTURES / "tiff-tiled.tiff")
tiff("tiff-multipage.tiff", rgb, "tiff_lzw", save_all=True, append_images=[rgba], icc_profile=ICC)
# A real libvips SubIFD pyramid exercises child-image references independently
# of the sanitizer's writer. TIFF descriptions and private EXIF are removable.
with tempfile.TemporaryDirectory(prefix="tungstn-fixtures-") as work:
    large = Path(work) / "pyramid.png"
    rgb.resize((128, 128)).save(large)
    command("vips", "tiffsave", large, FIXTURES / "tiff-subifds.tiff", "--tile",
            "--tile-width", "16", "--tile-height", "16", "--pyramid", "--subifd",
            "--compression", "lzw", "--properties")
engine = ROOT / "target/debug/image-tools/bin" / ("exiv2.exe" if sys.platform == "win32" else "exiv2")
command(engine, "-M", "set Exif.Photo.BodySerialNumber Ascii PRIVATE-SERIAL",
        "-M", "set Exif.Photo.MakerNote Undefined 80 82 73 86 65 84 69",
        "-M", "set Exif.Photo.ColorSpace Short 1",
        "-M", "set Exif.GPSInfo.GPSLatitudeRef Ascii N",
        "-M", "set Exif.GPSInfo.GPSLatitude Rational 52/1 1/1 1/1", source)
# Unreferenced original metadata must be removed, not merely unlinked.
with source.open("ab") as file:
    file.write(b"PRIVATE-UNREFERENCED-TIFF")


def bmp(name, bits=24, header_size=40, top_down=False, compression=0,
        masks=(), profile=False, profile_first=False):
    width, height = 23, 16  # row padding as well as palette/bit depth coverage
    dib = bytearray(header_size)
    struct.pack_into("<I", dib, 0, header_size)
    if header_size == 12:
        struct.pack_into("<HHHH", dib, 4, width, height, 1, bits)
    else:
        struct.pack_into("<iiHHI", dib, 4, width, -height if top_down else height, 1, bits, compression)
        struct.pack_into("<ii", dib, 24, 3780, 3780)
    palette = b""
    if bits <= 8:
        for n in range(1 << bits):
            value = n * 255 // ((1 << bits) - 1)
            palette += bytes([value, 255 - value, value] + ([] if header_size == 12 else [ord("P")]))
    pixel_rows = []
    for y in range(height):
        row = bytearray()
        if compression in (1, 2):
            # Absolute runs plus odd-byte padding and a final encoded run.
            if bits == 8:
                literal = bytes((x + y) % 256 for x in range(21))
            else:
                literal = bytes((((2*x+y) % 16) << 4) | ((2*x+1+y) % 16) for x in range(11))
            count = 21 if bits == 8 else 22
            row.extend(bytes([0, count]) + literal + bytes(len(literal) % 2))
            row.extend(bytes([width - count, 0x11, 0, 0]))
        else:
            for x in range(width):
                if bits == 24:
                    row.extend(bytes([x * 10, y * 15, (x + y) * 6]))
                elif bits in (16, 32):
                    if masks:
                        value = 0
                        for i, mask in enumerate(masks):
                            if mask:
                                shift = (mask & -mask).bit_length() - 1
                                value |= (((x + y + i * 4) * 7) % ((mask >> shift) + 1)) << shift
                    else:
                        value = (x * 941 + y * 1341) & ((1 << bits) - 1)
                    row.extend(value.to_bytes(bits // 8, "little"))
                else:
                    if x % (8 // bits) == 0:
                        row.append(0)
                    row[-1] |= ((x + y) % (1 << bits)) << (8 - bits - (x % (8 // bits)) * bits)
            row.extend(bytes((-len(row)) % 4))
        pixel_rows.append(row)
    pixels = b"".join(pixel_rows) + (b"\0\1" if compression in (1, 2) else b"")
    extra_masks = b""
    if masks:
        encoded = struct.pack("<" + "I" * len(masks), *masks)
        if header_size == 40:
            extra_masks = encoded
        else:
            dib[40:40 + len(encoded)] = encoded
    if header_size >= 40:
        struct.pack_into("<I", dib, 20, len(pixels))
    if header_size >= 108:
        struct.pack_into("<I", dib, 56, 0x4d424544 if profile else 0x73524742)
    if header_size == 124:
        struct.pack_into("<I", dib, 108, 4)  # perceptual intent
        dib[120:124] = b"PRIV"
    gap = b"PRIVATE-BMP-GAP\0"
    prefix_len = 14 + len(dib) + len(extra_masks) + len(palette)
    pixel_at = prefix_len + len(gap) + (len(ICC) if profile_first else 0)
    if profile:
        profile_at = prefix_len + len(gap) if profile_first else pixel_at + len(pixels)
        struct.pack_into("<II", dib, 112, profile_at - 14, len(ICC))
    trailer = b"PRIVATE-BMP-TRAILER"
    body = dib + extra_masks + palette + gap
    body += (ICC if profile_first else b"") + pixels + (ICC if profile and not profile_first else b"")
    file_header = struct.pack("<2sI4sI", b"BM", 14 + len(body) + len(trailer), b"PRIV", pixel_at)
    (FIXTURES / name).write_bytes(file_header + body + trailer)


bmp("bmp-core.bmp", header_size=12)
for bits in (1, 4, 8, 16, 24, 32):
    bmp(f"bmp-{bits}bit.bmp", bits=bits)
bmp("bmp-top-down.bmp", top_down=True)
bmp("bmp-rle4.bmp", bits=4, compression=2)
bmp("bmp-rle8.bmp", bits=8, compression=1)
bmp("bmp-bitfields.bmp", bits=16, compression=3, masks=(0xf800, 0x7e0, 0x1f))
bmp("bmp-v2.bmp", bits=16, header_size=52, compression=3, masks=(0x7c00, 0x3e0, 0x1f))
bmp("bmp-v3-alpha.bmp", bits=32, header_size=56, compression=3, masks=(0xff0000, 0xff00, 0xff, 0xff000000))
bmp("bmp-v4.bmp", bits=32, header_size=108, compression=3, masks=(0xff0000, 0xff00, 0xff, 0xff000000))
bmp("bmp-v5-profile.bmp", header_size=124, profile=True)
bmp("bmp-v5-profile-first.bmp", header_size=124, profile=True, profile_first=True)
print("Generated TIFF/BMP fixtures with synthetic metadata.")
