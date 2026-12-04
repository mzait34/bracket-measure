# Bracket AI + Bracket Measure (web, iPhone Safari / Android Chrome)

## Bracket AI (index.html) - no marker
Open the page, Start camera (or Try a sample photo). An on-device AI model (YOLO11n-seg trained on the Dentalai intraoral
dataset, run with onnxruntime-web) outlines every tooth, decides upper/lower, finds incisal edge, gingival margin, mesial and
distal of each crown and places the bracket (default middle/middle = 50 % of the crown). Tap a tooth for details. Values are
proportional (% of the crown); if a printed marker happens to be in view, approximate mm are added.
Training: `web/train/` (convert.py -> train.py -> export.py). Tests: `node web/test/toothseg.test.js`,
`python web/train/ref.py <pt> samples/frontal.jpg ref.json && node web/test/run_ai_e2e.js ref.json`.
Bracket check: your bracket STL files (`brackets/central|lateral|canine.stl`) are rendered to facial-view sprites
(`train/stl_to_sprite.py`). Each tooth is typed from the midline (central, lateral, canine), the planned bracket is drawn on
it at real size (mm estimated from the central incisor width, 8.5 mm upper / 5.4 mm lower, or from a marker if visible), and
a real metal bracket is found by matching the STL shape (edge NCC + edge strength). Within the tolerance (default 0.5 mm)
the frame turns GREEN, otherwise RED with an arrow and "move x mm incisal/gingival/mesial/distal".
Test: `node web/test/run_bracket_e2e.js` (STL bracket pasted on a real photo at 0 / 1.0 mm / 0.8 mm offsets; clean photo
must give no detections). The marker-based tools below are now on `measure.html`.

# Bracket Measure (manual, marker-based)

Live camera, no freezing. A printed ArUco marker of known size is tracked every frame; landmarks are stored in the
marker's plane (mm), so they stay pinned to the tooth while the phone moves. Pure static files, no build step.

## Use
1. Open `marker.html`, print at **100%**, measure the black square with a ruler, enter that value in Settings.
2. Tape the marker flat next to the tooth, in the same plane as the facial surface. Phone ~15-25 cm away, roughly perpendicular.
3. Start camera. Touch the screen at: Incisal edge, Gingival margin, Mesial, Distal (a magnifier shows what is under your finger;
   lift to place). Press on an existing point and drag to correct it. Aiming the centre circle and pressing `+` also works.
4. Crown height/width and the bracket position (default middle/middle, or a fixed mm height from the incisal edge) are shown in mm.

## AUTO (detect the edges)
Press **AUTO**, then touch the middle of the crown once. The app grows the crown region by colour (CIE Lab) from that point,
stops at the pink gingiva and at dark gaps/mouth, fills highlights, extends over a grey-bluish translucent incisal edge, and
places Incisal, Gingival, Mesial and Distal (set which side the midline is on in Settings). The outline is drawn; drag any point to fix it.
No machine learning; tested only on synthetic images (`node web/test/autodetect.test.js`, `python3 web/test/make_auto_scene.py`
+ `node web/test/run_auto_e2e.js`). Known limits: lower teeth touching the incisal edge merge into the crown (the app then
warns), strong shadows, stains, restorations, brackets already bonded, saliva glare. Always check the points.

## Guide cards (recommended)
Print `bracket-grid-cards-A4.pdf` (100%): each 60x40 mm card has the marker (20 mm) and a 1/5/10 mm grid. Keep Settings > marker size = 20.
With "Show guide-card grid overlay" on, the app draws a cyan copy of the printed grid over the live view; if it sits on the printed
lines, scale and tracking are right (if not, check print scale / marker size).

## Frame card (most accurate)
Print `bracket-frame-cards-A4.pdf` (100%): 94x62 mm card with 4 markers (ids 11-14, 14 mm) at the corners and a 50x50 mm window with mm ticks.
Cut the window and hold the card flat against the teeth so the tooth is inside the window: the scale and plane are then fitted
(least squares) from all visible markers and the tooth is *between* them (interpolation, not extrapolation). Works with 1-4 markers visible.
The marker-size setting is ignored in this mode. Do not mix cards during one measurement.

## Fixed-distance mode (tripod, no marker each time)
1. Mount the phone on a tripod at the working distance, show a marker/frame card, open Settings and press **Save current scale**.
2. Settings > Scale mode > **Fixed scale**. The scale is saved on the phone; the marker is no longer needed.
3. A dashed **1:1 guide box** (default 20 mm, adjustable) is drawn at the saved scale: hold a real object of that size
   at the tooth's plane and move the phone until it matches the box.
4. Whenever a marker is visible the status line says **move CLOSER / FARTHER / distance matches** (compared with the saved scale) - use it to return to the calibrated distance.
Assumes the camera stays perpendicular to the tooth and at the saved distance (points do not follow if the phone moves).
Tests: `node web/test/run_fixed_e2e.js <static.y4m> [nomarker]`, `node web/test/run_drag_e2e.js <static.y4m>` (drag to correct a point).

## Host it (iPhone camera needs HTTPS)
- Easiest: drag the `web/` folder onto https://app.netlify.com/drop
- Or from a Mac: `cd web && npx serve -l 8080` and, in another terminal, a tunnel such as `npx localtunnel --port 8080`; open the https URL on the iPhone.

## Tests (run in this repo's dev container)
- `node web/test/tooth.test.js` – homography + planning math.
- `python3 web/test/make_scene.py <bits.json> <dir> [static]` then `node web/test/run_e2e.js <dir>/scene.y4m [shot.png]` –
  Chromium with a fake camera plays a synthetic moving scene (marker + tooth with known 18 x 14 mm dots).

## Limits
Measurements are exact only for points in the marker plane; teeth are curved and sit a few mm off it, so treat results as
estimates and validate against a caliper before clinical use. Lens distortion is not corrected. Real-camera jitter is not covered by the synthetic test.
