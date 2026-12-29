from kit import *
from families.frp_vessel import vessel


def build(size, photo, tex, params):
    w, d, h = size
    photo.origin = (356, 216)
    brine_r = d / 2
    tank_r = (w - d) / 2
    tx, bx = -w / 2 + tank_r, w / 2 - brine_r
    top = vessel("vessel", tank_r, h * 0.882, h * 0.14, material("tank", "#1787d2", 0.3), tx, 0)
    black = material("valve", "#141416", 0.45)
    lathe("neck", [(tank_r * 0.42, top - 0.012), (tank_r * 0.42, top + h * 0.02)], black, (tx, 0), 32)
    # Automatic control head: 74 x 58 px in the photo; its depth is not visible.
    px = h / 558
    head_w, head_h = 78 * px, h - (top + h * 0.012)
    box("control_head", (head_w, tank_r * 1.15, head_h), (tx, 0, h - head_h / 2), black, 0.014, 4)
    face = photo.warp("control_face", rect(68, 50, 139, 102), (512, 375), tex)
    patch("control_face", head_w * 0.9, head_h * 0.84, (tx, h - head_h * 0.5), on_plane(-tank_r * 0.575 - 0.001), material("control_print", rough=0.35, image=face), 0.006)
    # Brine tank: stepped rim, slight taper, lid with a knob.
    cream = material("brine", "#dcd8d0", 0.55)
    bh = h * 0.643
    s = brine_r
    lathe("brine_tank", [(s * 0.8, 0), (s * 0.845, 0.008), (s * 0.86, 0.03), (s * 0.925, bh * 0.735), (s * 0.99, bh * 0.76), (s * 0.99, bh * 0.93)], cream, (bx, 0), 64)
    lathe("brine_lid", [(s * 0.985, bh * 0.925), (s, bh * 0.93), (s, bh * 0.95), (s * 0.97, bh * 0.957), (s * 0.3, bh * 0.985), (s * 0.14, bh * 0.986), (s * 0.13, bh), (s * 0.02, bh)], cream, (bx, 0), 64)
    for name, quad, zpx, res in (("brine_label", (196, 362, 291, 388), 375, (640, 176)), ("brine_logo", (225, 301, 258, 318), 309.5, (256, 132))):
        x0, y0, x1, y1 = quad
        img = photo.warp(name, rect(*quad), res, tex)
        r = s * (0.935 if name == "brine_label" else 0.995)
        z = (602 - zpx) * px
        if name == "brine_label":
            r = s * (0.86 + 0.065 * z / (bh * 0.735)) + 0.0025
        else:
            r = s * 0.99 + 0.0015
        patch(name, (x1 - x0) * px * 1.08, (y1 - y0) * px, (0, z), on_cylinder(r, bx, 0), material(f"{name}_print", rough=0.45, image=img), 0.02 if name == "brine_logo" else 0.002, rows=4)
    # Flexible brine line between valve and tank is in no photo, so it is left out.
