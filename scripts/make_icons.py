"""Generate the Cippi extension icons as PNGs. No third-party libraries.

Draws the mark: a graphite rounded tile carrying an off-white C ring (an
open ring, the Cippi's name) with a small sand dot at the opening.
"""
import math, struct, zlib
from pathlib import Path

SIZES = [16, 32, 48, 128]
OUT = Path("extension/icons")

FLOOR = (23, 23, 23)      # #171717
BORDER = (44, 44, 44)     # #2c2c2c
INK = (230, 227, 222)     # #e6e3de
SAND = (181, 166, 140)    # #b5a68c

def sd_round_rect(px, py, hw, hh, r):
    """Signed distance to a rounded rectangle centred on (0,0)."""
    ax = abs(px) - (hw - r)
    ay = abs(py) - (hh - r)
    dx = max(ax, 0.0)
    dy = max(ay, 0.0)
    return math.hypot(dx, dy) + min(max(ax, ay), 0.0) - r

def alpha_band(d, r0, r1, fade=1.0):
    """Anti-aliased coverage for a radial band [r0, r1]."""
    if d < r0 - fade or d > r1 + fade:
        return 0.0
    a = min(d - r0, r1 - d) / fade
    return max(0.0, min(1.0, a if a < 1.0 else 1.0))

def draw(size):
    px = [[None] * size for _ in range(size)]
    cx = cy = size / 2.0
    margin = size * 0.06
    hw = size / 2.0 - margin
    radius = size * 0.22
    # fill + border
    for y in range(size):
        for x in range(size):
            d = sd_round_rect(x + 0.5 - cx, y + 0.5 - cy, hw, hw, radius)
            if d < -1.0:
                if abs(d) < 2.0:
                    alpha = 1.0 - (abs(d) - 1.0)   # border band: 1-2px inside edge
                    px[y][x] = (BORDER[0], BORDER[1], BORDER[2], int(alpha * 255))
                else:
                    px[y][x] = (FLOOR[0], FLOOR[1], FLOOR[2], 255)
            elif -1.5 < d <= -0.5:
                px[y][x] = (BORDER[0], BORDER[1], BORDER[2], 255)
            elif d <= 2.0:
                px[y][x] = (FLOOR[0], FLOOR[1], FLOOR[2], int((1.0 - (d + 0.5) / 2.5) * 255))
    # the C ring: covers angles from gap/2 to 360-gap/2 (gap at 3 o'clock)
    gap_deg = 62.0
    ri = size * 0.30
    ro = size * 0.46
    band = (ri, ro)
    for y in range(size):
        for x in range(size):
            dx = x + 0.5 - cx
            dy = y + 0.5 - cy
            d = math.hypot(dx, dy)
            base = alpha_band(d, ri, ro, fade=max(1.0, size * 0.04))
            if base <= 0.0:
                continue
            ang = math.degrees(math.atan2(dy, dx))
            if ang < 0:
                ang += 360.0
            half = gap_deg / 2.0
            in_gap = (ang < half or ang > 360.0 - half)
            if in_gap:
                # fade near the gap boundary
                boundary = min(ang, 360.0 - ang)
                if boundary > half - 2.0:
                    continue
            ring_alpha = base
            if in_gap:
                ring_alpha = 0.0
            # also fade near gap edge: blend at boundary
            boundary_dist = min(abs(ang - half), abs(ang - (360.0 - half))) if not in_gap else min(ang - half, (360.0 - half) - ang)
            if in_gap and boundary_dist < 4.0:
                ring_alpha = base * max(0.0, 1.0 - (4.0 - boundary_dist) / 4.0)
            if ring_alpha <= 0.0:
                continue
            px[y][x] = blend(px[y][x], INK, ring_alpha)
    # sand dot in the opening of the C (at the 3 o'clock gap)
    sand_r = size * 0.095
    dx = cx + (size * 0.42) - (cx)  # radial center of band region
    sand_cx = cx + (ri + ro) / 2.0
    sand_cy = cy
    for y in range(size):
        for x in range(size):
            dd = math.hypot(x + 0.5 - sand_cx, y + 0.5 - sand_cy)
            a = max(0.0, min(1.0, (sand_r - dd) + 0.5))
            if a > 0:
                px[y][x] = blend(px[y][x], SAND, a)
    return px

def blend(base, color, alpha):
    if base is None:
        base = (0, 0, 0, 0)
    ba = base[3] / 255.0
    oa = alpha + ba * (1 - alpha)
    out = []
    for i in range(3):
        out.append(int(round(color[i] * alpha + base[i] * (1 - alpha))))
    return (out[0], out[1], out[2], int(round(oa * 255)))

def write_png(path, w, h, px):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    raw = b""
    for y in range(h):
        raw += b"\x00"
        row = b""
        for x in range(w):
            r, g, b, a = px[y][x] if px[y][x] else (0, 0, 0, 0)
            row += bytes((r, g, b, a))
        raw += row
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
    Path(path).write_bytes(png)

OUT.mkdir(parents=True, exist_ok=True)
for size in SIZES:
    write_png(OUT / f"cipy-{size}.png", size, size, draw(size))
    print("wrote", OUT / f"cipy-{size}.png")
