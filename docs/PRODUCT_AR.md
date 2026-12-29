# Product AR and 3D models

Lets a shopper see a product at its real size through the phone camera.
Covers this backend, the storefront (`AQUAKARTECOM`) and the CRM
(`AQUACRM25DEV`). Status of the first products: [PRODUCT_AR_PHASE1.md](PRODUCT_AR_PHASE1.md).

## How it fits together

1. **Pipeline** (`tools/ar-models/`, run by hand on a workstation): reads the
   public catalogue, builds GLB and USDZ in Blender, checks them.
2. **CRM** (Catalog → AR & 3D Models, or the product editor): staff verify the
   size, upload both files, approve, and switch AR on.
3. **Backend**: checks every file, stores it in Cloudinary, and adds `ar` to
   public product responses only while AR is live.
4. **Storefront**: shows "Will it fit in your space?" when `product.ar` exists.
   Android uses WebXR or Scene Viewer, iPhone uses AR Quick Look, desktop shows
   the 3D view.

A new product needs no code: its size, placement and files are data.
**Request models** in the CRM only marks products as requested. Nothing runs
automatically; somebody runs the pipeline and uploads the result. A product with
a new shape needs a new family file in `tools/ar-models/families/`, or a model
made elsewhere that passes the same checks.

## Data

`product.arModel` (`src/models/productAr.js`), `select: false`. Reads must ask
for `"+arModel"`. It is separate from the older `arPhotos`, which keeps working.

- Size: `dimensionsMm {length, width, height}`, `frontAxis` (which of length or
  width runs left to right), source, who verified it and when.
- Placement: `wall`, `floor`, `counter`, `under_counter`. Never derived from the
  category.
- Files: `glb`, `usdz`, optional `poster`, each with size and SHA-256.
- `generation`, `review`, `enabled`, `revision`, last history entries.

The status is calculated from this data (`src/services/productAr/view.js`), never stored.

## API

All `/v1/product-ar` routes need a CRM admin (`checkAdmin`).

| Route                                  | Purpose                                                 |
| -------------------------------------- | ------------------------------------------------------- |
| `GET /product-ar`                      | Counters and all products                               |
| `GET /product-ar/:id`                  | One product with source, photos and history             |
| `PUT /product-ar/:id`                  | Size, front, placement, source, verification, `enabled` |
| `POST /product-ar/:id/assets`          | Multipart `glb`, `usdz`, `poster`                       |
| `DELETE /product-ar/:id/assets/:kind`  | Remove a file                                           |
| `POST /product-ar/:id/review`          | `approved` or `rejected`, with a note                   |
| `POST /product-ar/generation-requests` | Mark products as waiting for a model                    |
| `POST /product-ar/:id/generation`      | Report progress, failure or missing photos              |

Every write to one product sends the `revision` it was based on. A stale one gets
409 `AR_REVISION_CONFLICT`. Switching on too early gets 409 `AR_NOT_READY` with
the reasons.

Public product responses gain `ar` only when the size is verified, both files are
valid, the model is approved and AR is on:

```json
{
  "placement": "wall",
  "dimensionsMm": { "width": 380, "depth": 220, "height": 890 },
  "glb": { "url": "…", "type": "model/gltf-binary", "bytes": 228772 },
  "usdz": { "url": "…", "type": "model/vnd.usdz+zip", "bytes": 226590 },
  "posterUrl": null,
  "version": 3
}
```

Source, reviewer, history and problems are never public.

## Rules

- Files are checked by content, not by name: GLB up to 5 MB, USDZ up to 8 MB,
  100,000 triangles. The model must match the verified size within 5 mm or 1%,
  whichever is larger, and stand on height 0.
- Changing size, placement or a file withdraws the approval and switches AR off.
- Files are named by their hash: identical files are stored once and a new
  version always has a new URL. A replaced file is deleted only when no product
  uses it.
- Known gap: if a file is being deleted while somebody uploads the identical file
  to another product, the new reference can lose its file. Uploading again fixes it.

## Privacy and security

- The site never receives camera images. AR runs in the browser or in Google's or
  Apple's viewer on the phone.
- The camera starts only after a tap.
- `Permissions-Policy: camera=()` on the storefront is unchanged. WebXR uses
  `xr-spatial-tracking`, and the viewers are separate apps.

## Building models

```bash
node tools/ar-models/run.mjs --blender <path to Blender 4.5> --out <folder>
#   --only <key,key>   build some products
#   --force            rebuild unchanged ones
```

It runs one Blender at a time at low priority and skips products whose inputs did
not change. It never uploads. Sizes come from the catalogue; `specs.json` holds
the photo crops, assumptions and missing photos of each product.

## Before going live: staging checks

These need real uploads and real phones, so automated tests don't cover them.

1. Upload one product through the CRM. Check that Cloudinary allows raw
   `.glb` and `.usdz` files on this account.
2. `curl -I` both URLs. `Access-Control-Allow-Origin` must allow the site. The
   USDZ should be served as `model/vnd.usdz+zip`; test Quick Look if it isn't.
3. iPhone (Safari and Chrome) and Android (Chrome, one phone with ARCore and one
   without): open, place, move, turn, exit, refuse the camera, poor light.
4. Measure the placed product with a tape measure. Record the result for each device.

## Deployment order

1. **Backend.** Adds an optional field; no migration. Public responses don't
   change until a product is switched on.
2. **CRM.** Needs the backend.
3. **Storefront.** Shows nothing new while no product has `ar`.
4. Do the staging checks, then switch on one product, then the rest.

## Rollback

- One product: **Turn AR off** in the CRM. The API stops sending `ar` at once.
  Product pages are cached for 5 minutes and may be served stale for 15 more
  while they refresh.
- Storefront or CRM: redeploy the previous version. The other parts keep working.
- Backend: redeploy the previous version. `arModel` stays in the database unused.
  Uploaded files stay in Cloudinary.
