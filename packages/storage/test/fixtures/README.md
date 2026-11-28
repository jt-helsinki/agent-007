# Image fixtures

Tiny files, committed so the tests need no network and no image tool. Everything except `photo.jpg` is written by
`test/make-fixtures.ts`; to check or regenerate, run from `packages/storage`:

```
node test/make-fixtures.ts <empty dir>
cmp test/fixtures/photo.png <empty dir>/photo.png   # and so on for each file
```

The output is byte-identical for a given Node zlib and `@jsquash/webp` version (checked on Node 26.13.1, arm64 macOS).

| File | Size | How it is made | Used for |
|---|---|---|---|
| `photo.png` | 16x8, RGB, 8 bit | Pixel (x, y) = red 16x, green 30y, blue 128; one IDAT, `zlib.deflateSync` default level; IHDR, IDAT, IEND only | PNG detection, derivation, determinism |
| `photo.jpg` | 16x8 | `sips -s format jpeg photo.png --out photo.jpg` (macOS 27.0.1 `sips`, default quality). Not reproducible elsewhere; sips writes a JFIF APP0 and a small EXIF APP1 | JPEG detection; input for the next file |
| `photo-exif-rotated.jpg` | 16x8 stored, 8x16 displayed | `photo.jpg` with its APP1 removed and, after APP0, a new APP1: `Exif\0\0` + big-endian TIFF with one IFD0 entry, Orientation (0x0112) = 6, followed by the text `GPSLatitude=60.1699N GPSLongitude=24.9384E Serial=SN-12345`; then a COM segment `camera-owner-secret` | orientation applied, EXIF/GPS/comment dropped |
| `photo.webp` | 16x8 | Same pixels, `@jsquash/webp` non-SIMD encoder, quality 90; its `VP8 ` chunk wrapped as VP8X (flag 0x08, EXIF) + `VP8 ` + `EXIF` chunk (`MM\0*...` + `GPSLatitude=60.1699N Serial=SN-12345`) | WebP derivation, metadata dropped |
| `animated.webp` | 16x8, 2 frames | VP8X with flag 0x02 (animation) + `ANIM` (6 zero bytes) + two `ANMF` frames (16-byte frame header, duration 100 ms, each holding the same `VP8 ` chunk) | animated WebP refused |
| `bomb.png` | header 60000x60000 | Valid PNG signature and IHDR claiming 60000x60000 RGB 8 bit; IDAT of 10 zero bytes; IEND | decompression-bomb guard (header check before decoding) |
| `vector.svg` | | `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><script>alert(1)</script></svg>`, no newline | SVG refused |
