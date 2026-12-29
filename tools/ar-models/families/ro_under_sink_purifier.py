from kit import *


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (367 - 1282, 324)
    white = material("shell", "#eef0f4", 0.28)
    navy = material("navy", "#1f3270", 0.25)
    n_front, n_side = 28, 14

    # Plan: flat back, straight sides, full round front (as the lid shows).
    def plan(scale_w=1.0, inset=0.0):
        half = w / 2 * scale_w - inset
        nose = d * 0.30
        y_start = -d / 2 + inset + nose
        pts = [(half, d / 2 - inset - (d - nose - 2 * inset) * i / n_side) for i in range(n_side)]
        for i in range(n_front + 1):
            a = math.pi * i / n_front
            c, s = math.cos(a), math.sin(a)
            # Superellipse: flatter face, tight corners.
            pts.append((half * math.copysign(abs(c) ** 0.62, c), y_start - nose * abs(s) ** 0.62))
        pts += [(-half, y_start + (d - nose - 2 * inset) * (i + 1) / n_side) for i in range(n_side)]
        return pts

    def base_top(y):
        t = max(0.0, min(1.0, (y + d * 0.2) / (d * 0.62)))
        return h * (0.05 + 0.17 * t * t * (3 - 2 * t))

    def rim(y):
        # The lid line dips a little to the front and back.
        return h * (0.905 + 0.02 * math.cos((y / d) * math.pi))

    p0, p1 = plan(0.97, 0.004), plan()
    rings("base", [[(x * 0.97, y * 0.98, 0) for x, y in p0], [(x, y, h * 0.012) for x, y in p0], [(x, y, base_top(y)) for x, y in p0]], navy, 35)
    rings("shell", [[(x, y, base_top(y) - 0.001) for x, y in p1], [(x, y, h * 0.5) for x, y in p1], [(x, y, rim(y) - 0.012) for x, y in p1],
                    [(x * 0.99, y * 0.994, rim(y)) for x, y in p1], [(x * 0.95, y * 0.973, rim(y) + 0.002) for x, y in p1]], white, 40)
    lid = [[(x * s, y * (1 - (1 - s) * 0.8), rim(y) + 0.001 + (h - 0.001 - h * 0.925) * z) for x, y in p1] for s, z in
           ((0.95, 0), (0.93, 0.3), (0.82, 0.66), (0.6, 0.9), (0.3, 0.995), (0.02, 1.0))]
    rings("lid", lid, navy, 50)
    # Front artwork, unwrapped from the three-quarter photo.
    img = photo.warp("front", [(1322, 90), (1450, 88), (1440, 392), (1328, 386)], (512, 1024), tex, "print")
    nose = d * 0.30

    def surface(x, z):
        c = min(0.9999, abs(x) / (w / 2)) ** (1 / 0.62)
        return (x, -d / 2 + nose - nose * math.sqrt(1 - c * c) ** 0.62 - 0.0016, z)
    patch("front_art", w * 0.86, h * 0.80, (0, h * 0.475), surface, material("front_print", rough=0.28, image=img, image_alpha=True), 0.01, 24, 4)
