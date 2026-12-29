# Product AR: phase 1 readiness

As of 2026-12-30. How it works: [PRODUCT_AR.md](PRODUCT_AR.md).

**Nine models are built and pass every automated check. None is uploaded,
approved or public.** Staff must confirm the placement and look at each model.
Nothing has been tested on a real phone.

## Models

Sizes come from the product descriptions and match the requested sizes exactly.
Width and depth are as seen from the front.

| Product                            | Width × depth × height (mm) | Placement       | Triangles | GLB    | USDZ   |
| ---------------------------------- | --------------------------- | --------------- | --------- | ------ | ------ |
| Kent Bathroom Water Softener 5.5L  | 380 × 220 × 890             | Wall (confirm)  | 4,272     | 223 KB | 221 KB |
| Kent Automatic Water Softener 25   | 330 × 570 × 1120            | Floor (confirm) | 4,942     | 184 KB | 262 KB |
| Kent Automatic Water Softener 40   | 330 × 570 × 1336            | Floor (confirm) | 4,998     | 191 KB | 265 KB |
| Kent Automatic Water Softener 100L | 650 × 400 × 1400            | Floor (confirm) | 5,832     | 335 KB | 298 KB |
| Kent Sandfilter                    | 232 × 232 × 1005            | Floor           | 3,780     | 264 KB | 192 KB |
| Kent Iron Filter                   | 232 × 232 × 1005            | Floor           | 3,780     | 258 KB | 186 KB |
| Kent Grand Star ZWW                | 400 × 230 × 540             | Wall            | 1,408     | 142 KB | 141 KB |
| kent Excell Plus                   | 390 × 200 × 520             | Under counter   | 4,452     | 334 KB | 265 KB |
| Kent Sterling Plus                 | 245 × 445 × 420             | Under counter   | 2,544     | 568 KB | 557 KB |

"Confirm" means the catalogue doesn't state the mounting. It was judged from the
photos or the product type.

## What each model assumes, and photos that would improve it

### Kent Bathroom Water Softener 5.5L

- Assumed: The block behind the collar only fills the published 220 mm depth; its shape is not from a photo.
- Needed: Side view.
- Needed: Rear view with the wall bracket.

### Kent Automatic Water Softener 25

- Assumed: The 25L and 40L pages show the same photo; the label comes from the 40L image.
- Needed: Rear view with the inlet, outlet and drain.

### Kent Automatic Water Softener 40

- Assumed: Housing assumed to be the 25L housing made taller.
- Needed: A photo of the 40L itself (its page reuses the 25L picture).
- Needed: Rear view with the inlet, outlet and drain.

### Kent Automatic Water Softener 100L

- Assumed: The tanks stand side by side as photographed; on site they can be placed differently.
- Needed: Side or rear view of the control valve and its connections.

### Kent Sandfilter

- Needed: Close-up of the top valve and its ports.

### Kent Iron Filter

- Needed: Close-up of the top valve and its ports.

### Kent Grand Star ZWW

- Assumed: Depth of the tap recess is estimated.
- Assumed: The front photo is stretched about 12% to the published width.
- Needed: Side view (depth and front curve).
- Needed: Confirm the 400 mm width: the photo is narrower (about 355 mm at 540 mm height).

### kent Excell Plus

- Assumed: 390 x 200 x 520 mm matches the purifier unit alone, so the storage tank and tap are left out.
- Assumed: The clear cover is modelled opaque: its front shows the parts as a photo and its sides are plain.
- Needed: Dimensions of the separate 7 L storage tank.
- Needed: Dimensions of the tap.
- Needed: Side view of the purifier unit.

### Kent Sterling Plus

- Needed: Rear view with the connections.

## Phase 2: waiting for confirmed sizes

No models were made for these.

| Product                         | Suggested size, L × W × H (mm) | Why it waits                                        |
| ------------------------------- | ------------------------------ | --------------------------------------------------- |
| Kent Automatic 8L               | 472 × 225 × 648                | Manufacturer figure; not in our catalogue           |
| Kent Automatic Sand Filter 100L | 322 × 332 × 1384               | Manufacturer figure; not in our catalogue           |
| Kent Pressure Booster           | 500 × 270 × 590                | Manufacturer figure; not in our catalogue           |
| Kent Washing Machine Softener   | 215 × 140 × 820                | Older specifications disagree                       |
| Grundfos 0.7 HP + 24 L tank     | 520 × 340 × 680                | Our page says 52 × 34 × 68 mm, probably centimetres |

To release one: enter the size, its source and the check mark in the CRM, then
build the model.

## Catalogue mistakes found, not changed

- Auto 25L, Auto 40L and Grundfos are in the subcategory
  "Wall-Mount-Ro-Purifiers". None of them is a purifier.
- The Auto 40L page shows the Auto 25L photo.
- The Pressure Booster title says "Bootser", and its description has stray
  backticks.
- The Washing Machine Softener description contains visible HTML code.

## Validation

| Check                                               | Result                               |
| --------------------------------------------------- | ------------------------------------ |
| Size of GLB and USDZ against the catalogue          | 9 of 9 within 5 mm or 1%             |
| Khronos glTF validator                              | 9 of 9 without errors or warnings    |
| Apple ARKit compliance checker (`usdchecker` rules) | 9 of 9 without problems              |
| Backend file checks                                 | 9 of 9 pass                          |
| Real iPhone and Android phones                      | **Pending**: no device was available |
| Files served by Cloudinary (type and CORS)          | **Pending**: needs a staging upload  |

## Storage and page speed

- Storage for all nine: 2.4 MB GLB and 2.3 MB USDZ.
- A product page downloads no 3D code and no model until the shopper taps.
- The first tap loads the viewer (about 300 KB compressed) and one GLB
  (142 to 568 KB). An iPhone opens the USDZ directly, without the viewer.
- In desktop Chrome with software rendering and local model files, the 3D view
  was ready in about 3 seconds. Speed on phones isn't measured yet.
