"""Generate the Cippi extension icons from the artwork, without third-party
libraries.

Source: assets/cippi-icon.png (a rounded graphite tile carrying the off-white
C). The script trims the transparent margin, fits the tile to a square and
box-filters it down to the icon sizes, averaging with premultiplied alpha so
edges stay clean.

Usage: python scripts/make_icons.py
"""
import math
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "assets" / "cippi-icon.png"
OUT = ROOT / "extension" / "icons"
SIZES = [16, 32, 48, 128]


def read_png(path):
    """Decode an 8-bit, non-interlaced RGB or RGBA PNG into (w, h, rows)."""
    data = Path(path).read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG: " + str(path))
    pos = 8
    width = height = None
    channels = None
    idat = b""
    while pos < len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if kind == b"IHDR":
            width, height, depth, color, compression, filt, interlace = struct.unpack(">IIBBBBB", body)
            if depth != 8 or compression != 0 or filt != 0 or interlace != 0:
                raise ValueError("unsupported PNG format (need 8-bit, non-interlaced)")
            if color == 6:
                channels = 4
            elif color == 2:
                channels = 3
            else:
                raise ValueError("unsupported PNG color type " + str(color))
        elif kind == b"IDAT":
            idat += body
        elif kind == b"IEND":
            break
    raw = zlib.decompress(idat)
    stride = width * channels
    rows = []
    prev = bytearray(stride)
    at = 0
    for _ in range(height):
        ftype = raw[at]
        at += 1
        line = bytearray(raw[at:at + stride])
        at += stride
        if ftype == 1:
            for i in range(channels, stride):
                line[i] = (line[i] + line[i - channels]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = line[i - channels] if i >= channels else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                a = line[i - channels] if i >= channels else 0
                b = prev[i]
                c = prev[i - channels] if i >= channels else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 0xFF
        elif ftype != 0:
            raise ValueError("bad PNG filter " + str(ftype))
        px = []
        if channels == 4:
            px = [(line[i], line[i + 1], line[i + 2], line[i + 3]) for i in range(0, stride, 4)]
        else:
            px = [(line[i], line[i + 1], line[i + 2], 255) for i in range(0, stride, 3)]
        rows.append(px)
        prev = line
    return width, height, rows


def crop_square(rows):
    """Trim fully transparent edges, then crop the centred square."""
    h = len(rows)
    w = len(rows[0])
    xs = [x for y in range(h) for x in range(w) if rows[y][x][3] > 0]
    ys = [y for y in range(h) for x in range(w) if rows[y][x][3] > 0]
    if not xs:
        raise ValueError("the source artwork is fully transparent")
    left, right = min(xs), max(xs) + 1
    top, bottom = min(ys), max(ys) + 1
    side = min(right - left, bottom - top)
    cx = (left + right) // 2
    cy = (top + bottom) // 2
    x0 = max(0, min(w - side, cx - side // 2))
    y0 = max(0, min(h - side, cy - side // 2))
    return [row[x0:x0 + side] for row in rows[y0:y0 + side]], side


def axis_weights(src_len, dst_len):
    out = []
    for i in range(dst_len):
        start = i * src_len / dst_len
        end = (i + 1) * src_len / dst_len
        first = int(start)
        last = min(src_len - 1, int(math.ceil(end)) - 1)
        weights = []
        for j in range(first, last + 1):
            overlap = min(end, j + 1) - max(start, j)
            if overlap > 0:
                weights.append((j, overlap))
        out.append(weights)
    return out


def resize(rows, size, dst):
    xw = axis_weights(size, dst)
    yw = axis_weights(size, dst)
    out = []
    for y in range(dst):
        band = [(rows[j], wy) for j, wy in yw[y]]
        out_row = []
        for x in range(dst):
            r = g = b = a = wsum = 0.0
            for src_row, wy in band:
                for j, wx in xw[x]:
                    px = src_row[j]
                    weight = wx * wy
                    alpha = px[3] / 255.0
                    r += px[0] * alpha * weight
                    g += px[1] * alpha * weight
                    b += px[2] * alpha * weight
                    a += alpha * weight
                    wsum += weight
            if a <= 0.0:
                out_row.append((0, 0, 0, 0))
            else:
                out_row.append((int(round(r / a)), int(round(g / a)), int(round(b / a)), int(round(255 * a / wsum))))
        out.append(out_row)
    return out


def write_png(path, rows):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    h = len(rows)
    w = len(rows[0])
    raw = b""
    for row in rows:
        raw += b"\x00"
        for r, g, b, a in row:
            raw += bytes((r, g, b, a))
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 9))
           + chunk(b"IEND", b""))
    Path(path).write_bytes(png)


def main():
    w, h, rows = read_png(SRC)
    square, side = crop_square(rows)
    OUT.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        write_png(OUT / f"cipy-{size}.png", resize(square, side, size))
        print("wrote", (OUT / f"cipy-{size}.png").relative_to(ROOT), "from", w, "x", h, "art")


if __name__ == "__main__":
    main()
