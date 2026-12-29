from kit import *


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (237 - 624, 324)
    # The purifier unit fills x 929..1221, y 47..433 of the photo.
    X = lambda x: (x - 1075) / 292 * w
    Z = lambda y: (433 - y) / 386 * h
    white = material("housing", "#e9ecef", 0.35)
    base = material("chassis", "#dfe3e8", 0.4)
    cover = material("cover", "#aebbcb", 0.15)
    front = material("internals_print", rough=0.2, image=photo.warp("internals", rect(930, 48, 1220, 212), (1024, 579), tex))
    z0, z1 = Z(212), h
    # Back plate and shelf are solid; the clear cover shows the photo inside.
    box("back_plate", (w * 0.985, 0.012, z1 - z0), (0, d / 2 - 0.006, (z0 + z1) / 2), base, 0.003)
    box("shelf", (w, d, Z(186) - z0), (0, 0, (Z(186) + z0) / 2), base, 0.004)
    loft("cover", [(Z(187), w * 0.985, d - 0.004, 0.012, 0), (z1 - 0.012, w * 0.985, d - 0.004, 0.012, 0), (z1 - 0.003, w * 0.965, d - 0.018, 0.012, 0), (z1, w * 0.93, d - 0.035, 0.012, 0)], cover, 30)
    patch("internals", w * 0.985, z1 - z0 - 0.002, (0, (z0 + z1) / 2), on_plane(-d / 2 - 0.0), front, 0.008, 4, 4)
    # Three 10-inch filter housings.
    r = 41 / 292 * w
    cy = -d / 2 + r + 0.012
    seg = 64
    for i, x in enumerate((977, 1067, 1161)):
        cx = X(x)
        def ribbed(rad, z, depth):
            return [(cx + rad * (1 - depth * (0.5 + 0.5 * math.cos(8 * TAU * j / seg)) ** 6) * math.cos(TAU * j / seg),
                     cy + rad * (1 - depth * (0.5 + 0.5 * math.cos(8 * TAU * j / seg)) ** 6) * math.sin(TAU * j / seg), z) for j in range(seg)]
        rings(f"bowl{i}", [ribbed(r * 0.74, 0, 0), ribbed(r * 0.82, 0.006, 0.02), ribbed(r * 0.86, 0.04, 0.07), ribbed(r * 0.9, Z(255), 0.07), ribbed(r * 0.93, Z(246), 0)], white, 30)
        lathe(f"cap{i}", [(r * 0.93, Z(248)), (r, Z(245)), (r, Z(226)), (r * 0.9, Z(222)), (r * 0.5, Z(218)), (r * 0.5, z0 + 0.002)], white, (cx, cy), 48)
    for x in (1022, 1114):
        tube(f"link{x}", [(X(x - 20), cy, Z(221)), (X(x + 20), cy, Z(221))], 0.008, white)
