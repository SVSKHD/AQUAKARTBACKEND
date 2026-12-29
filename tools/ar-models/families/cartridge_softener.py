from kit import *


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (388, 216)
    px = h / 576  # photo scale: the product is 576 px tall
    Z = lambda y: (612 - y) * px
    white = material("housing", "#f1f1f3", 0.35)
    clear = material("chamber", "#dfe7ee", 0.12, alpha=0.38)
    frost = material("rim", "#e6e8ec", 0.45, alpha=0.85)
    black = material("handle", "#101014", 0.3)
    fitting = material("fitting", "#d9dbdf", 0.3)
    cy = -d / 2 + 60 * px  # the widest ring touches the front of the envelope
    # Fluted resin housing.
    seg = 72
    def flute(r, z, depth):
        return [(r * (1 - depth * (0.5 + 0.5 * math.cos(12 * TAU * j / seg)) ** 3) * math.cos(TAU * j / seg),
                 cy + r * (1 - depth * (0.5 + 0.5 * math.cos(12 * TAU * j / seg)) ** 3) * math.sin(TAU * j / seg), z) for j in range(seg)]
    R = 49 * px
    rings("housing", [flute(R * 0.78, 0, 0), flute(R * 0.9, 0.008, 0.01), flute(R * 0.93, 0.03, 0.05), flute(R, Z(318), 0.05), flute(R, Z(300), 0)], white, 30)
    lathe("collar", [(R, Z(304)), (59 * px, Z(301)), (60 * px, Z(296)), (60 * px, Z(262)), (57 * px, Z(256)), (50 * px, Z(254))], white, (0, cy), 56)
    lathe("neck", [(50 * px, Z(256)), (50 * px, Z(233)), (44 * px, Z(230))], white, (0, cy), 40)
    for sx in (-1, 1):
        box(f"lug{sx}", (0.018, 0.05, 28 * px), (sx * 50 * px, cy - 0.02, Z(244)), white, 0.004)
    # Clear eight-sided salt chamber with a frosted band and an open rim.
    def octagon(r, z, r_in=None):
        return [(r * math.cos(TAU * (k + 0.5) / 8), cy + r * math.sin(TAU * (k + 0.5) / 8), z) for k in range(8)]
    c = 1 / math.cos(math.pi / 8)
    rings("chamber", [octagon(47 * px * c, Z(231)), octagon(54 * px * c, Z(85))], clear, 20, cap=False)
    rings("rim_band", [octagon(54 * px * c, Z(85)), octagon(56 * px * c, Z(46))], frost, 20, cap=False)
    rings("rim", [octagon(56 * px * c, Z(48)), octagon(59.5 * px, Z(46)), octagon(60 * px, Z(37)), octagon(58 * px, h), octagon(52 * px, h), octagon(52 * px, Z(46))], frost, 20, cap=False)
    # Inlet and outlet: tee, clear elbow, black teardrop lever.
    for sx in (-1, 1):
        x_end = sx * (w / 2 - 0.0175)
        y = cy - 0.012
        tube(f"pipe{sx}", [(sx * 46 * px, y, Z(243)), (x_end, y, Z(243))], 0.012, white, 16)
        lathe_nut = tube(f"nut{sx}", [(sx * 66 * px, y, Z(243)), (sx * 78 * px, y, Z(243))], 0.0165, white, 16)
        tube(f"elbow{sx}", [(x_end - sx * 0.004, y, Z(240)), (x_end - sx * 0.004, y, Z(212))], 0.0095, fitting, 12)
        tube(f"line{sx}", [(x_end - sx * 0.004, y, Z(210)), (sx * 60 * px, y, Z(206)), (sx * 46 * px, y, Z(212))], 0.004, fitting, 8)
        # Lever: 27 px wide, 48 px tall teardrop pointing down.
        pts = []
        for k in range(28):
            a = TAU * k / 28
            r = 0.0175
            zz = r * math.sin(a)
            if zz < 0:
                zz *= 2.6
            pts.append((r * math.cos(a) * (1 if zz >= 0 else (1 + zz / (r * 2.6)) ** 0.55 if zz > -r * 2.6 else 0), zz))
        rings(f"lever{sx}", [[(x_end + x * s, y - 0.014 - t, Z(243) + zz * s) for x, zz in pts] for s, t in ((0.93, 0), (1, 0.004), (1, 0.012), (0.9, 0.016))], black, 50)
    # Fills the published depth only; see "assumptions" in specs.json.
    back = d / 2
    box("depth_block", (0.07, back - (cy + 40 * px), 0.05), (0, (back + cy + 40 * px) / 2, Z(262)), white, 0.005)
    img = photo.warp("name_plate", rect(131, 326, 160, 597), (112, 1024), tex)
    patch("name_plate", 29 * px, 271 * px, (0, Z(461)), lambda x, z: on_cylinder(R * (0.93 + 0.07 * z / Z(318)) + 0.0015, 0, cy)(x, z), material("plate_print", rough=0.3, image=img), 14.5 * px)
    img = photo.warp("brand", rect(131, 206, 163, 229), (256, 184), tex)
    patch("brand", 32 * px, 23 * px, (0, Z(217.5)), on_plane(cy - 48.5 * px), material("brand_print", rough=0.35, image=img), 0.001, rows=2)
