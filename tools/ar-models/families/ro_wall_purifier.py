from kit import *


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (162, 280)
    # The front fills x 34..356, y 7..496 of the photo.
    X = lambda x: (x - 195) / 322 * w
    Z = lambda y: (496 - y) / 489 * h
    white = material("shell", "#eceef0", 0.3)
    silver = material("band", "#b4b6ba", 0.3, 0.6)
    img = photo.warp("front", rect(34, 7, 356, 496), (704, 1024), tex, "warm")
    front = material("front_print", rough=0.3, image=img)
    # Straight wall side, gently curved front; widths read from the photo.
    outline = [(496, 0.70), (490, 0.79), (470, 0.875), (430, 0.905), (300, 0.935), (283, 0.94)]
    upper = [(283, 0.94), (262, 0.945), (120, 0.965), (50, 0.975), (28, 0.985), (12, 1.0), (7, 1.0)]

    def section(y_px, k, bulge=0.036, inset=0.0):
        half = w * k / 2
        pts, n = [], 26
        for i in range(n + 1):
            t = -1 + 2 * i / n
            corner = max(0.0, (abs(t) - 0.86) / 0.14)
            y = -d / 2 + bulge * t * t + inset + 0.03 * (1 - math.sqrt(max(0, 1 - corner ** 2)))
            pts.append((half * t, y, Z(y_px)))
        return pts + [(half, d / 2, Z(y_px)), (-half, d / 2, Z(y_px))]

    low = rings("lower", [section(y, k, inset=0.018 if y > 492 else 0.012 if y > 480 else 0.008) for y, k in outline], white, 35)
    # Tap recess, slanted like the photo.
    zs = [Z(484), Z(445), Z(330), Z(306)]
    hw = [X(312), X(310), X(300), X(262)]
    depth = [0.06, 0.1, 0.09, 0.0]
    tool = rings("tool", [[(-a, -d, z), (a, -d, z), (a * 0.82, -d / 2 + 0.02 + e, z), (-a * 0.82, -d / 2 + 0.02 + e, z)] for a, z, e in zip(hw, zs, depth)], white)
    cut(low, tool)
    project_front(low, front, (-w / 2, w / 2), (0, h), 0.45)
    up = rings("upper", [section(y, k) for y, k in upper], white, 35)
    project_front(up, front, (-w / 2, w / 2), (0, h), 0.45)
    band = rings("band", [section(y, 0.958, inset=-0.0) for y in (284, 263)], silver, 35)
    project_front(band, front, (-w / 2, w / 2), (0, h), 0.45)
    # Display housing stands slightly proud.
    disp = rings("display", [[(X(x), y, Z(p)) for x, y in ((a, -d / 2 + 0.012), (b, -d / 2 + 0.012), (b - 4, -d / 2), (a + 4, -d / 2))]
                             for p, a, b in ((194, 118, 272), (118, 106, 284))], white, 30)
    project_front(disp, front, (-w / 2, w / 2), (0, h), 0.45)
    # Tap.
    y = -d / 2 + 0.052
    blue, tap = material("tap_blue", "#1b63b5", 0.35), material("tap_white", "#f4f6f8", 0.3)
    lathe("tap_body", [(0.008, Z(494)), (0.011, Z(490)), (0.013, Z(470)), (0.0145, Z(445)), (0.012, Z(440))], tap, (X(196), y), 24)
    lathe("tap_collar", [(0.015, Z(441)), (0.018, Z(438)), (0.018, Z(431)), (0.008, Z(426))], blue, (X(196), y), 24)
    tube("tap_mount", [(X(196), y, Z(455)), (X(196), y + 0.05, Z(455))], 0.008, tap)
