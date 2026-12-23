Synthetic image fixtures; no user photos. Licensed under the repository license.
Regenerate from the repository root with:
  node desktop/scripts/generate-image-upload-fixtures.mjs
Requires desktop pnpm dependencies, staged Exiv2, Python/Pillow, tiffcp and vips.
ICC profiles come from Sharp/libvips. Most images are 24x16; BMP is 23x16 to
exercise row padding, and the TIFF SubIFD pyramid starts at 128x128.

content-credentials.* and TIFF C2PA fields contain synthetic opaque payloads,
not signed credentials. JPEG includes single/multipart APP11 JUMBF; WebP includes
static/animated RIFF C2PA. PNG uses caBX. adobe-extended.jpeg has a standard Adobe
color header plus extra synthetic metadata in a progressive JPEG.
arot-restarts.jpeg includes an APP10 index of the scan's restart markers.
hdr-*, color-p3, histogram and suggested-palettes exercise retained PNG display
chunks: cICP, mDCV, cLLI, hIST and multiple sPLT palettes (8/16-bit entries).
TIFF covers both byte orders, all eight orientations, pages/SubIFDs, strips/tiles,
separate planes, alpha/CMYK/palette/16-bit and uncompressed/LZW/Deflate/PackBits/
CCITT/JPEG payloads. Private fields include root/EXIF/GPS, XMP/IPTC/Photoshop/C2PA
and unreferenced trailer data. BMP covers CORE/INFO/V2/V3/V4/V5 headers, 1/4/8/16/
24/32-bit pixels, top-down rows, bitfields/alpha, RLE4/8 and relocated embedded ICC.

Qualify removal, encoded payloads, pixels, alpha, color, animation and every TIFF
image/page with node desktop/scripts/qualify-image-uploads.mjs. Sharp and Pillow
are independent test decoders; neither is added to the sanitation runtime.

apple-idot.png: synthetic 4x4 RGBA gradient with cICP, pHYs, EXIF orientation, a private test comment and an Apple iDOT index. Its two IDAT segments cover two rows each, using a zlib full-flush restart between segments. Generated without user image data.
