from kit import *


def vessel(prefix, radius, z_top, boot_h, body, cx=0, cy=0, boot_radius=None):
    """FRP pressure vessel with a rubber boot; returns the neck height."""
    boot_radius = boot_radius or radius
    black = material("boot", "#1d1b1c", 0.7)
    lathe(f"{prefix}_boot", [(boot_radius * 0.9, 0), (boot_radius * 0.985, 0.006), (boot_radius, 0.02),
                             (boot_radius, boot_h - 0.004), (boot_radius * 0.985, boot_h)], black, (cx, cy), 56)
    r = radius * 0.972
    dome = radius * 1.02
    profile = [(r, boot_h - 0.01), (r, z_top - dome)]
    profile += [(r * math.cos(a), z_top - dome + dome * math.sin(a)) for a in [math.pi / 2 * k / 12 for k in range(1, 11)]]
    lathe(f"{prefix}_tank", profile, body, (cx, cy), 56)
    return z_top


def build(size, photo, tex, params):
    w, _, h = size
    r = w / 2
    body = material("tank", params["body"], 0.32)
    black = material("valve", "#17191d", 0.45)
    top = vessel("vessel", r, h * 0.888, h * 0.16, body)
    # Manual top valve: threaded neck, port body, ribbed cap.
    v = r * 0.53
    lathe("neck", [(v * 0.78, top - 0.012), (v * 0.8, top + h * 0.018), (v * 0.66, top + h * 0.022)], black)
    lathe("valve_body", [(v * 0.82, top + h * 0.02), (v * 0.9, top + h * 0.028), (v * 0.9, top + h * 0.062), (v * 0.78, top + h * 0.068)], black)
    lathe("valve_cap", [(v * 0.8, top + h * 0.066), (v, top + h * 0.072), (v, h - 0.012), (v * 0.94, h - 0.003), (v * 0.6, h)], black)
    for k in range(20):
        a = TAU * k / 20
        rib = box(f"rib{k}", (0.006, 0.0045, h * 0.024), (0, -v * 0.995, h - 0.012 - h * 0.013), black)
        rib.rotation_euler = (0, 0, a)
    for sx in (-1, 1):
        port = lathe(f"port{sx}", [(0.017, 0), (0.017, 0.012), (0.011, 0.012), (0.011, 0.003)], black, seg=20)
        port.rotation_euler = (math.pi / 2, 0, 0)
        port.location = (sx * 0.024, -v * 0.86, top + h * 0.045)
    # Printed label and name, placed as in the photo (127 px = the diameter).
    scale = w / 127
    ox = {"label": params["label"], "text": params["text"]}
    for key, box_px in ox.items():
        x0, y0, x1, y1 = box_px
        lw, lh = (x1 - x0) * scale, (y1 - y0) * scale
        z = h - ((y0 + y1) / 2 - params.get("topPx", 31)) / 536 * h
        img = photo.warp(f"{key}", rect(x0, y0, x1, y1), (384, round(384 * lh / lw)), tex, "light" if key == "text" else None)
        patch(key, lw, lh, (0, z), on_cylinder(r * 0.972 + 0.0012), material(f"{key}_print", rough=0.4, image=img, image_alpha=key == "text"), rows=4)
