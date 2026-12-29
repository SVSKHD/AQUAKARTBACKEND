from kit import *


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (367 - 313, 237)
    white = material("cabinet", "#eceae7", 0.38)
    grey = material("lid", "#c9c1bd", 0.4)
    dark = material("seam", "#8d8885", 0.6)
    lid = h * 0.17 if h < 1.2 else 0.19  # the head is the same part on both sizes
    bh = h - lid
    # Body: slightly narrower at the floor, rounded front corners.
    side = 0.007
    bw = w - 2 * side - 0.004
    loft("body", [(0, bw * 0.93, d * 0.925, 0.05, 0), (0.012, bw * 0.95, d * 0.94, 0.05, 0), (bh * 0.97, bw, d * 0.978, 0.045, 0), (bh, bw, d * 0.978, 0.045, 0)], white, corner=8)
    # Raised side panels with grip and flutes.
    for sx in (-1, 1):
        px = sx * (w / 2 - 0.016)
        p = box(f"side{sx}", (0.028, d * 0.56, bh * 0.86), (px, d * 0.15, bh * 0.5), white, 0.012, 4)
        for y, z0, z1, wide in ((-0.015, 0.1, 0.72, 0.04), (0.075, 0.1, 0.72, 0.045), (0.17, 0.1, 0.86, 0.04)):
            t = box("tool", (0.02, wide, bh * (z1 - z0)), (sx * (w / 2 - 0.002), y, bh * (z0 + z1) / 2), white, 0.009, 3)
            cut(p, t)
        cut(p, box("tool", (0.036, 0.12, 0.05), (sx * (w / 2 - 0.006), 0.03, bh * 0.845), white, 0.015, 3))
    loft("seam", [(bh - 0.002, bw * 0.985, d * 0.965, 0.045, 0), (bh + 0.006, bw * 0.985, d * 0.965, 0.045, 0)], dark)
    # Lid: low front hatch, slope, steep display face, flat top.
    f, z = -d / 2, bh + 0.004
    prof = [(f, z), (f, z + lid * 0.16), (f + d * 0.05, z + lid * 0.24), (f + d * 0.37, z + lid * 0.44),
            (f + d * 0.455, z + lid * 0.93), (f + d * 0.52, h), (f + d * 0.9, h - lid * 0.06), (d / 2, h - lid * 0.2), (d / 2, z)]
    top = extrude_profile("lid", prof, w, grey, 0.017)
    # Taper the head towards the top, as in the photo.
    for v in top.data.vertices:
        t = max(0, (v.co.z - (z + lid * 0.3)) / lid)
        v.co.x *= 1 - 0.13 * t
    box("hatch_line", (w * 0.7, 0.002, 0.004), (0, f + 0.0005, z + lid * 0.11), dark)
    # Display on the steep face.
    y0, z0, y1, z1 = f + d * 0.37, z + lid * 0.44, f + d * 0.455, z + lid * 0.93
    tilt = (y1 - y0) / (z1 - z0)
    length = math.hypot(y1 - y0, z1 - z0)
    surf = lambda lift: (lambda x, s: (x, y0 + (y1 - y0) * s / length - lift, z0 + (z1 - z0) * s / length))
    patch("bezel", w * 0.52, length * 0.96, (0, length * 0.54), surf(0.0035), material("bezel", "#b9b4b2", 0.35, 0.2), 0.012)
    img = photo.warp("display", [(466, 40), (519, 43), (508, 92), (459, 89)], (512, 440), tex)
    patch("display", w * 0.44, length * 0.8, (0, length * 0.55), surf(0.005), material("display_print", rough=0.25, image=img), 0.006)
    # Vertical name plate; the photo gives its place on the front face.
    lh, lw = 0.52 * bh, 0.058
    img = photo.warp("name_plate", [(387, 249), (420, 254), (427, 584), (394, 576)], (128, 1024), tex)
    zc = bh * 0.52
    slope = (d * 0.978 - d * 0.94) / 2 / bh
    patch("name_plate", lw, lh, (0, zc), lambda x, z: (x, -(d * 0.94) / 2 - slope * z - 0.0015, z), material("plate_print", rough=0.3, image=img), lw / 2)
