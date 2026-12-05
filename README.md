# Trafik Watcher

Record a short clip of a traffic violation on your phone and have it checked for two
things: a rider without a helmet, and more than two people on one two-wheeler. The
vehicle's number plate is read off the same frames where it is legible.

```
apps/
  web-api/   Hono API — YOLOv8n gate, then a vision model for the helmet, rider count, plate
  mobile/    Expo React Native app — records 5-30s, extracts frames on-device, uploads them
```

## How a report flows

1. The app records a clip of 5 to 30 seconds and pulls evenly spaced JPEG frames out of it
   **on the phone** — a few hundred kilobytes instead of tens of megabytes. The frame count
   scales with clip length, 3 to 12.
2. `POST /frames` runs the local YOLOv8n model over each frame. If no frame holds both a
   person and a vehicle, the request returns there and the vision model is never called.
3. The frames YOLO *did* find a rider in are cropped to the vehicle, downscaled, and up to
   `VISION_MAX_FRAMES` of them (spread across the clip) go to the vision model in one
   request, which answers the scene questions: is a helmet being worn, and how many people
   are on the two-wheeler.
4. In parallel, the **plate stage** runs over the same rider frames: a licence-plate
   detector locates the plate, the frame is cropped to it at native resolution and enlarged,
   and each of the best few crops gets its own transcription-only call. A plate is reported
   only when independent reads agree.
5. A clip is a violation if either rule is broken. `violationReasons` says which — it can
   hold both. The plate never affects it.

### Who counts the riders

The vision model does, not YOLO. YOLO already produces person boxes, and
`debug.yolo.peopleOnTwoWheeler` reports how many of them overlap a motorcycle or bicycle
box — but that number is only a cross-check and never decides a verdict. Box overlap
cannot tell a third rider from a pedestrian standing behind the machine, and riders occlude
each other, so it both over- and under-counts. Accusing someone on that basis is worse than
reporting the count as unknown.

So `personCount` is `null` whenever the vision model did not answer, and `null` is not `0`:
zero would assert an empty bike and could clear an overloaded one. The app renders null as
`—`.

Only `motorcycle` and `bicycle` count for this rule. Three people in a car is not a
violation, which is why the overloading check uses a narrower class list
(`TWO_WHEELER_CLASSES`) than the rider gate (`VEHICLE_CLASSES`).

### Reading the number plate

The plate gets its own stage, because it is not the same kind of question as the other two.

Helmets and rider counts are questions about a scene, and a frame framed for them works
fine. A plate is a few centimetres of fine, high-frequency detail on an object that is
mostly sky, tarmac and rider by area — read out of a scene-framed image, it spans a handful
of patch tokens and the model is guessing. So the plate stage builds its own images:

1. **Locate.** `plateDetectorService.ts` runs a YOLOv9-t trained on licence plates over the
   region around the vehicle. COCO's 80 classes contain no plate, so `yolov8n.onnx` cannot
   do this — it finds the motorcycle, not the plate on it.
2. **Crop at native resolution.** The search runs on a downscaled crop (the detector works
   at 640px anyway), but the extraction happens from the full-resolution frame, so the crop
   keeps every pixel the camera captured. Searching and cropping on the same downscaled
   image would discard the detail the stage exists to recover.
3. **Enlarge.** The crop is scaled up to `PLATE_CROP_MAX_PX` with lanczos. This adds no
   information, which makes it look pointless — it is not. A vision model sees fixed-size
   patches, so a plate 90px wide lands on roughly one patch and is unreadable however clean
   it is. Enlarging spreads the same glyphs over enough patches to resolve them.
4. **Read, several times.** The best few crops are ranked by `plateWidthPx × √sharpness` and
   each gets its own call with a prompt that is only about transcription — no helmets, no
   rider counting, no instructions about which vehicle to pick.
5. **Agree, or report nothing.** See below.

Why `vehicleBox` and not `subjectBox`: the crop for the helmet question has to include the
rider, and a rider is roughly twice the height of the bike. Unioning them doubles the crop
height and halves the resolution the plate gets, for no added plate detail. `inspectFrame`
returns both boxes so each stage takes the trade-off it wants.

#### Agreement

**A plate is reported only when more than one independent read produces exactly the same
characters** (`PLATE_MIN_AGREEMENT`, default 2). One model reading one frame gets a
character wrong often enough to matter, and a plate wrong by one character names somebody
else's vehicle. Two different moments of the clip, read in separate calls, agreeing exactly,
is far stronger evidence than one confident answer.

Agreement is compared with separators stripped, so `MH 12 AB 1234` and `MH12AB1234` count as
the same vehicle. It is deliberately **whole-string, never per-character**: voting character
by character would let the server assemble a plate that no read actually produced, which is
the plausible-reconstruction failure this codebase refuses everywhere else.

When fewer reads succeed than the threshold, the surviving ones must all agree rather than
the stage refusing outright — a `null` from another frame means "could not read it", which
is not evidence against the frame that could, and refusing there would be stricter than the
single-call behaviour this replaced.

If the stage finds no plate, the combined call's own reading is used as a fallback. That
costs nothing extra — it is the same request that answers the helmet question — and it still
covers angled or partly occluded plates the detector misses. `debug.plateStage.source` says
which one produced the answer.

The plate is the only field in the report that names a specific person's vehicle, so it is
held to a stricter rule than the rest: **a partial read is reported as no read.** The prompt
tells the model to answer `null` rather than guess at characters it cannot resolve, and
`parsePlate` in `visionService.ts` then throws away anything that is not plainly a plate —
prose, `"N/A"`, `"not visible"`, fragments under three characters, and any string carrying
punctuation. Accepted plates are uppercased with whitespace collapsed, so `MH 12 AB 1234`
and `MH12AB1234` cannot read as two different vehicles.

A rejected guess is not silently discarded: `debug.plateRejected` holds what the model
offered, and the response carries `plateDiscarded: true` so the app can say "a reading was
discarded" instead of "no plate was visible". Only the flag is sent, never the text —
putting the refused string in the response would land it on screen, which is the whole
thing refusing it was meant to prevent.

The prompt also requires `plate` and `analysis` to agree. Without that they can disagree in
the worst direction: the model names the plate in prose at high confidence while leaving the
field null, so the server has a plate it will not use and the user is told it was
unreadable. Five clauses pushing toward `null` plus a separate instruction to describe the
plate made that outcome likely, and a model can satisfy both at once by hedging the field.

#### When it still comes back null

Some causes are upstream of anything the server can do, and the debug payload is built to
tell them apart rather than leaving you guessing:

- **`debug.plateStage.candidates[].plateWidthPx`** — the plate's width in the frame's own
  pixels. This is the first number to read. Below roughly 60–80px there is not enough detail
  in the capture for any reader to recover, and the fix is the capture (get closer, zoom
  before recording), not the prompt or the model.
- **`debug.yolo.frameSizes`** — what the phone actually uploaded. This is the ceiling on
  everything downstream. It is reported because it cannot be read off the client code:
  expo-camera documents its `videoQuality` resolution tiers (`2160p`/`1080p`/`720p`/`480p`)
  as **Android only**, so what an iPhone really records is a question only the pixels
  answer.
- **`debug.plateStage.reads[]`** — each read's `plate`, `rejected`, `confidence` and `note`.
  Several non-null reads that disagree means the agreement rule did its job and the capture
  was marginal; all-null reads with a healthy `plateWidthPx` points at the model.
- **`debug.plateStage.platesDetected: 0`** — the detector never found a plate. Usually the
  plate is not in shot: it is only legible from behind or in front, and a clip shot from the
  side has none.

Motion blur is the other upstream limit, and it lands hardest on exactly the high-contrast
fine detail a plate consists of. The stage counters it by *selecting* rather than averaging:
candidates are ranked by sharpness as well as size, so the sharpest moment of the clip is
what gets read, instead of whichever frames happened to fall on an even spacing.

Frames are still cropped to the subject for the helmet call, which is close to free: the
frame is capped at `VISION_FRAME_MAX_PX` either way, so the token cost is unchanged; what
changes is what those pixels are of. On a test frame a subject occupying 4% of the image
became 51% of what the model sees. Set `VISION_CROP_TO_SUBJECT=0` to go back to whole
frames; `debug.vision.croppedToSubject` reports how many were actually cropped.

The remaining lever is the model. A 4-bit 7B running locally is the weakest OCR of the
options here; the hosted 235B reads plates markedly better. If plates matter, that is the
switch to make.

Known limitation: YOLOv8n letterboxes every frame into 640x640, so a very tall image loses
a lot of detail — a 960x2133 test photo was detected as `person` but its motorcycle was
missed, which gates the clip out as "no rider found". Portrait phone video (720x1280) is
less extreme but affected by the same thing.

## Running it

**API** (needs `.env` at the repo root — see `.env.example`):

```bash
pnpm install                          # installs apps/web-api only
pnpm --filter web-api db:migrate      # once, if DATABASE_URL is set
pnpm api                              # binds 0.0.0.0:3000
pnpm vision                           # run vision server
```

`DATABASE_URL` is optional — without it the API runs exactly as before, analysing and
returning reports without keeping them. See [Storing reports](#storing-reports).

**Dashboard** (needs the API running):

```bash
pnpm dashboard        # http://localhost:5173, proxies /api to localhost:3000
```

The dev server proxies `/api` to the API, so the browser stays on one origin and there is
no CORS to configure. Point it elsewhere with `VITE_API_TARGET`.

**Mobile app** (installs separately — see `apps/mobile/README.md` for why):

```bash
pnpm mobile:install
cd apps/mobile && cp .env.example .env   # point EXPO_PUBLIC_API_URL at your LAN IP
pnpm mobile                              # then open in Expo Go on a real phone
```

## Camera zoom

The record screen frames the shot automatically before recording starts, and you can then
adjust by pinch or by the +/− buttons on the right edge. The chosen level travels with the
clip into `debug.clientMeta.zoom`, alongside `debug.clientMeta.lens`.

### Auto-zoom

Framing happens **before** `recordAsync`, not during it, with a short pre-roll — which is
what makes the question of mid-recording zoom support moot rather than load-bearing.

Two mechanisms, preferred in this order:

1. **Telephoto lens (iOS).** `getAvailableLensesAsync()` is queried for
   `AVCaptureDeviceTypeBuiltInTelephotoCamera`, and `selectedLens` switches to it if
   present. This is true optical magnification: it *resolves* detail that digital zoom can
   only enlarge, which is exactly the distinction a plate turns on. No digital zoom is
   stacked on top (`AUTO_ZOOM_WITH_TELEPHOTO = 0`) — the goal is already met by better
   means, and compounding it would only narrow the field of view further.
2. **Digital zoom**, `AUTO_ZOOM_DIGITAL = 0.1`, on Android and on iPhones with no
   telephoto. `selectedLens` and `getAvailableLensesAsync` are both iOS-only, so there is
   no lens path on Android at all. Lowered from 0.3 after roadside testing — 30% of an
   unknown maximum was too tight to hold a moving rider.

**If the pill reads a percentage rather than a lens name, this phone has no telephoto.**
Base-model iPhones ship wide and ultra-wide only; telephoto is a Pro-line feature. On such
a device there is no optical path at all and every bit of zoom is a crop, which is worth
knowing before blaming the reader for a plate it could not have resolved.

Switching lenses tears down and rebuilds the capture session, so the code waits for
`onCameraReady` to fire a *second* time before recording — bounded by a timeout, since
nothing documents that it re-fires. Starting `recordAsync` mid-reconfiguration is the
failure that wait exists to avoid.

The on-screen pill names whichever fired — the lens's own `localizedName`, or the digital
percentage. They look identical through the viewfinder and behave differently, so the
distinction is worth the pixels. `debug.clientMeta.lens` carries the same thing plus the
*available* lenses (`Back Telephoto Camera; available: …`), which is what separates "this
phone has no telephoto, so the optics were the limit" from "it had one and the framing was
still wrong" when `plateWidthPx` comes back small.

**The trade to watch:** a tighter frame is easier to lose a moving rider out of. A clip
with no rider in it is gated out by YOLO and produces *no report at all*, which is worse
than a report with an unreadable plate. That is why the digital default is modest and why
`AUTO_ZOOM_DIGITAL` lives in `config.ts` where it is easy to tune against real footage.

### Known limitation: you cannot widen past the pinned lens

`zoom` is a fraction of the **selected** lens's range. With the telephoto pinned at
`zoom: 0`, the frame sits at that lens's own field of view and the `−` button is correctly
dead — there is nothing below it. The readout is therefore labelled **min**, never
"widest": zoom 0 on the telephoto is still narrower than the camera system can go, and
calling it the widest view would be false.

This was tried the other way round and reverted. Dropping the telephoto for digital zoom
from the default camera did make the frame widenable, but **real footage came back visibly
worse** — same apparent framing, fewer real pixels on the plate, which is precisely the
detail the plate stage exists to recover. The optics win.

The repair, if the narrow frame proves a problem in use, is **not** a button that switches
back to a wider lens. Recording begins moments after the screen opens, so such a control
would be live *during* the recording; expo-camera documents nothing about changing
`selectedLens` mid-recording, but it does say under `recordAsync` that "Flipping camera
during a recording results in stopping it". A lens switch is also a capture-device change,
so a stray tap would likely cost the whole clip. The safe shape is a short **framing window
before `recordAsync` is called**, where a lens choice costs nothing.

Zoom is worth having here for a specific reason: YOLO letterboxes every frame to 640x640 and
the vision model gets frames capped at `VISION_FRAME_MAX_PX`, so a vehicle that fills more
of the original frame keeps more real pixels through both downscales. Framing tightly at
capture time is the cheapest version of the crop-and-zoom idea above — which is also why the
zoom level is the first thing to check when a plate came back unreadable.

Two things about the units, because they are easy to get wrong:

- **`zoom` is `0`–`1`, a fraction of whatever this device's maximum is** — not a
  magnification factor. `0.5` is not "2x"; on one phone it may be 3x and on another 50x.
- **There is no API to ask what the maximum is.** expo-camera exposes no max-zoom query
  (`getAvailableLensesAsync` is iOS-only and returns lens identifiers, not factors). That is
  why the UI reads "40%" rather than a magnification — a factor label would be fabricated.

Past the device's optical range the zoom is digital, which crops and upscales rather than
resolving more detail. It still helps by filling the frame, but it is not free.

Pinch needs `react-native-gesture-handler` (in Expo Go, so no development build) and the
`GestureHandlerRootView` wrapper in `src/app/_layout.tsx`. Without that wrapper the gesture
silently never fires on Android.

Manual pinch and +/− still work *during* a recording, and that path remains unverified for
the same reason as before — the expo-camera docs say nothing about whether a `zoom` change
takes effect mid-recording. Auto-zoom no longer depends on the answer, because it applies
its framing before `recordAsync` is called.

## Deploying the API (Google Cloud Run)

`Dockerfile` builds the API image; only `apps/web-api` is installed, since the mobile app
is not a workspace member. The YOLO weights are committed, so nothing is fetched at build
time. The app already reads `PORT` and binds `0.0.0.0`, which is all Cloud Run requires.

Cloud Run scales to zero, so an idle service costs nothing. It was chosen over the other
free tiers because YOLOv8n inference is ~8.7 GFLOPs per frame and most free tiers cap CPU
far below what that needs — Render's free instance is 0.1 vCPU, which would turn a
six-frame clip into minutes of work.

The gcloud CLI installs from a tarball without Homebrew:
https://cloud.google.com/sdk/docs/install-sdk

```bash
gcloud auth login
gcloud config set project <PROJECT_ID>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
```

Put the secrets in Secret Manager rather than in the deploy command, where they would be
visible in the console and in your shell history. The database URL belongs here too — it
contains a password:

```bash
printf '%s' 'a-long-random-string'  | gcloud secrets create trafik-api-key   --data-file=-
printf '%s' 'sk-or-v1-your-key'     | gcloud secrets create openrouter-token --data-file=-
printf '%s' 'postgresql://...'      | gcloud secrets create trafik-database-url --data-file=-
printf '%s' 'another-long-random'   | gcloud secrets create trafik-dashboard-key --data-file=-
```

Each secret needs `roles/secretmanager.secretAccessor` granted to the service's runtime
account, or the revision fails to start — including any secret added later, which is the
easy one to forget:

```bash
gcloud secrets add-iam-policy-binding trafik-database-url \
  --member "serviceAccount:<PROJECT_NUMBER>-compute@developer.gserviceaccount.com" \
  --role roles/secretmanager.secretAccessor
```

Run `db:migrate` from your own machine against the same `DATABASE_URL` before the first
deploy that uses it. The container does not apply DDL on boot, on purpose: cold starts
would race each other to alter the same table, and a schema change would ship silently
with a deploy instead of being a step someone ran and watched.

Then deploy. `--source .` builds on Google's amd64 workers, which avoids the architecture
trap described at the top of the `Dockerfile`:

```bash
gcloud run deploy trafik-watcher \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --cpu 2 --memory 2Gi \
  --concurrency 4 --max-instances 3 --timeout 300 \
  --set-secrets "API_KEY=trafik-api-key:latest,VISION_API_TOKEN=openrouter-token:latest,DATABASE_URL=trafik-database-url:latest,DASHBOARD_KEY=trafik-dashboard-key:latest" \
  --set-env-vars "VISION_API_URL=https://openrouter.ai/api/v1/chat/completions,VISION_API_MODEL=qwen/qwen3-vl-235b-a22b-instruct,VISION_MAX_FRAMES=6,VISION_FRAME_MAX_PX=1024,VISION_TIMEOUT_MS=90000"
```

Why those flags:

- **`--memory 2Gi`** — a six-frame request peaked at 680 MiB in the container, most of it
  the loaded ONNX session rather than the frames. That is also why the 512 MB free tiers
  elsewhere are not an option: the service would not survive its first request.
- **`--concurrency 4`** — the default is 80. The 680 MiB baseline is shared, but each
  in-flight request adds decoded frames and letterboxed tensors on top; eighty at once
  would exhaust 2 GiB. Cloud Run adds instances instead, at no extra total cost, since it
  bills CPU-seconds either way.
- **`--max-instances 3`** — a hard ceiling on spend if something hammers the endpoint.
- **`--timeout 300`** — the request is held open for the whole model round trip.
- **`--allow-unauthenticated`** — the phone has no Google credentials; `API_KEY` is what
  actually guards the ingest routes. `/health` stays open, which is what makes
  `curl https://<url>/health` a useful first check.
- **No `PORT`** — Cloud Run sets it and rejects a service that overrides it.

Free tier: 180,000 vCPU-seconds a month. At `--cpu 2` that is ~25 hours of request time,
so roughly 3,000 reports at 30s each. CPU is the binding limit, not memory or requests.
The allowance is per billing account and is measured on `us-central1` rates.

The image was verified before first deploy by building for `linux/amd64` and running it:
it starts in ~12s, `/health` answers, `/frames` returns 401 without a key, and YOLO runs a
real forward pass. Note that a local amd64 build on Apple silicon runs under emulation, so
per-frame timings measured that way are roughly an order of magnitude slower than the same
image on Cloud Run — use the `debug.yolo` figures from the deployed service, not local
ones, when tuning `VISION_MAX_FRAMES`.

Then point the phone at the service: put the `Service URL` gcloud prints in
`EXPO_PUBLIC_API_URL` and the same `API_KEY` in `EXPO_PUBLIC_API_KEY` in
`apps/mobile/.env`, and **restart Metro** — `EXPO_PUBLIC_*` values are inlined into the
bundle at build time, so a Fast Refresh keeps using the old ones.

A local MLX server cannot be reached from a deployed API: `localhost:8080` there is the
container, not your Mac. Local and deployed are separate configurations, not one.

`railway.json` and `nixpacks.toml` are still in the repo and still correct if you go back
to Railway; Railway reads them and ignores the `Dockerfile`'s Cloud Run specifics.

## API routes

| Route | Body | Notes |
| --- | --- | --- |
| `GET /health` | — | `{ "status": "ok", "database": "configured" \| "not-configured" }` |
| `POST /frames` | multipart, repeated `frames` field + optional `meta` JSON | What the mobile app uses. Max 12 frames, 2 MB each, 12 MB total. |
| `POST /video-process/` | multipart, `file` field | Whole-video ingest; the server does the ffmpeg sampling. Max 2 MB, so not usable from a phone. |
| `GET /api/violations/counts` | — | Totals plus `latestId`. Answers "is there anything new?" without fetching rows. |
| `GET /api/violations` | `?limit=50&before=<id>&all=1` | Newest first, `debug` excluded. Violations only unless `all=1`. |
| `GET /api/violations/:id/debug` | — | The full diagnostics blob for one row, fetched on demand. |
| `GET /dashboard/` | — | The built dashboard, when `apps/web-dashboard/dist` exists. Static files, no key. |

The ingest routes require `x-api-key` matching `API_KEY`. The read routes accept either
`DASHBOARD_KEY` or `API_KEY` — see [Two keys, and why](#two-keys-and-why). `/health` and the
static dashboard files are open; the dashboard's own data comes from the read routes, so the
page is useless without a key.

The read routes answer `503` when `DATABASE_URL` is unset, so "nothing recorded yet" and
"storage was never wired up" cannot be mistaken for each other.

Both ingest routes return the same analysis shape:

```json
{
  "human": true, "ridingVehicle": true, "helmet": false, "helmetChecked": true,
  "personCount": 3, "maxRiders": 2, "overloaded": true,
  "plate": "MH 12 AB 1234", "plateDiscarded": false,
  "plateSource": "plate-stage", "plateFrameIndex": 3,
  "violation": true, "violationReasons": ["no-helmet", "overloaded"],
  "confidence": 0.82, "analysis": "…",
  "violationId": "01JDQ8S7F3K9M2P5R8T1V4W6X0", "debug": { }
}
```

`violation` is the OR of the rules; `violationReasons` is why. `personCount`, `plate` and
`helmetChecked` are `null`/`false` when the vision model did not answer — in that case
`violation: false` means "not checked", not "clean".

`violationId` is the stored row's id, or `null` when storage is unconfigured or the write
failed. It is the only way a client can tell a report that was kept from one that exists
only in that response.

## Storing reports

Reports go to Postgres. Without `DATABASE_URL` the API behaves exactly as it did before
storage existed: clips are still analysed and returned, just not kept. Nothing about
storage can fail a request — a clip costs real money and up to ninety seconds of
vision-model time, so a dropped row is logged while the response still goes out.

```bash
# once, and after any change to apps/web-api/src/db/schema.sql
pnpm --filter web-api db:migrate

# no database needed: ids, input validation, summaries, TLS handling, the SQL under
# pg-mem, and the dashboard's static route
pnpm --filter web-api test

# against the real DATABASE_URL: the things pg-mem cannot execute — the regex CHECK, the
# aggregate FILTER, RLS state, and the catalog's own view of types and nullability.
# Writes one row and deletes it.
pnpm --filter web-api db:verify
```

`db:verify` is the one to run after any schema change, and against a new database before
trusting it. Verified on PostgreSQL 18.7 (Neon): 44 checks.

**Where to host it.** Any Postgres works — only `DATABASE_URL` changes. The connection
string contains a password, so on Cloud Run it belongs in Secret Manager alongside
`VISION_API_TOKEN`.

| | |
| --- | --- |
| **Neon** | Free tier, auto-suspends and **auto-resumes on connect**. Recommended. |
| **Supabase** | Also fine, but a free project is **paused after ~7 days of low activity** and needs a manual unpause from the dashboard. See below. |
| **Cloud SQL** | Works, but bills for an always-on instance, which cancels out Cloud Run scaling to zero. |

### Two connection strings, not one

Every one of these hosts gives out a pooled and a direct string, and they are not
interchangeable:

| Use the **pooled** string for | Use the **direct** string for |
| --- | --- |
| `DATABASE_URL` — the running API | `db:migrate` |

The API wants the pooled one because Cloud Run opens and drops connections constantly:
each container instance brings its own pool, instances come and go, and the figure that
exhausts a small Postgres plan is pool size times instance count. The migration wants the
direct one because it is a single long transaction doing DDL, which is what an unpooled
session is for.

Telling them apart: on **Neon** the pooled hostname contains `-pooler`, and the direct
string is the identical string with `-pooler` deleted from it. On **Supabase** the
pooled string is the *Transaction pooler* on port `6543`, and the direct is port `5432`.

Put both in `.env` and the right one gets used automatically — `db:migrate` reads
`DIRECT_DATABASE_URL` and the API reads `DATABASE_URL`:

```
DATABASE_URL=postgresql://…@ep-example-12345678-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
DIRECT_DATABASE_URL=postgresql://…@ep-example-12345678.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
```

`DIRECT_DATABASE_URL` is optional and only ever used locally; Cloud Run never migrates, so
it does not need it. Without it, `db:migrate` falls back to `DATABASE_URL` and warns if
that one looks pooled.

### If you use Supabase

The transaction pooler does not support *named* prepared statements. That is fine here:
`pool.query(sql, params)` sends unnamed ones, so nothing needs disabling — but do not add a
`name` to a query object.

**RLS is on for this table, and it has to be.** Supabase publishes the `public` schema over
an HTTP API governed by row-level security, so a table here with RLS *off* is readable by
anyone with the anon key — a key designed to ship inside client code. `schema.sql` therefore
ends with `alter table violations enable row level security;` and defines no policies, which
denies every row to every role except the table's owner. The owner is whoever ran the
migration, which is the role the API connects as, so the API is unaffected. If you ever
point the API at a separate lower-privileged role, add a policy for it rather than turning
RLS off — the symptom will be an API that stores reports and lists none.

### The table holds every clip, not only the violations

It is named `violations` but a row is written for each analysed clip, with a `violation`
boolean the dashboard filters on. Keeping only the positives would throw away the
denominator — "the detector found nothing" would be indistinguishable from "nobody
recorded anything" — and the clips that *fail* are the ones carrying the diagnostics worth
reading. `?all=1` on `GET /api/violations` is how you see them.

### Ids are ULIDs

`id` is a 26-character ULID generated by the application, not a serial or a UUID. Its
leading 48 bits are a millisecond timestamp, so it sorts lexicographically by creation
time: `order by id desc` is the newest-first ordering with no second index, and `id <
cursor` is stable keyset pagination that does not skip or repeat rows as new ones arrive.
A serial would leak the row count to anyone who saw one id; a v4 UUID would sort randomly.

Stored as `text` with a `CHECK`, deliberately not `char(26)` — `char(n)` blank-pads a
short value instead of rejecting it, and then compares equal to things it is not.

### Which frame?

Three frame columns, and they do not mean the same kind of thing:

| Column | Meaning |
| --- | --- |
| `frame_count` | How many frames the client uploaded. |
| `rider_frame_indexes` | Frames YOLO found a rider on a vehicle in. |
| `violation_frame_indexes` | The frames the verdict was **based on** — those sent to the vision model. |
| `plate_frame_index` | The frame the reported plate was actually read from. Exact. |

`violation_frame_indexes` is an evidence set, **not** "the frame where the violation
happened". The vision model is handed a batch of frames and returns one verdict for the
batch with no per-frame attribution, so a single culpable frame is not something this
pipeline knows; naming one would be inventing it. Pinning it down would cost one vision
call per frame instead of one per clip.

`plate_frame_index` *is* exact, because plate crops are read one call each, so the winning
read has a known origin — which is what makes a plate checkable by hand.

### Columns that nothing fills yet

Three were asked for and are in the schema, but no code populates them:

- **`latitude` / `longitude` / `location_accuracy_m`** — the mobile app does not request
  location permission, so no coordinates are sent. Needs `expo-location` on the capture
  side. The server already validates and stores them if they appear in `meta`.
- **`file_url_path` / `thumbnail_path`** — the phone extracts frames on-device and uploads
  only those, so the video never leaves it. Filling these needs either video upload from
  the app or the server saving the frames it already receives to object storage.
- **`captured_by`** — defaults to `'admin'`. Worth being blunt: the API authenticates with
  one shared key that every install of the app carries, so this is whatever the submitter
  claimed, not a verified identity. **It is not an audit trail** and must not be presented
  as one until there are per-user credentials.

`summary` is assembled from the verdict by the server, not written by a model: a second
vision call to summarise facts already in hand would cost money per report and could
contradict the columns beside it. `model_notes` is the model's own prose — useful to a
human reading one report, never something to parse or filter on.

## Dashboard

`apps/web-dashboard` is a Vite + React page that lists what the API has stored. In
production the API serves the built bundle itself at `/dashboard/`, so there is one origin,
one deploy, and no CORS. In development the Vite dev server proxies `/api` to the API,
which reproduces the same single-origin arrangement.

It refreshes on a button, never on a timer. **Check for new** is one aggregate query that
compares `latestId` against what is on screen; **Refresh** refetches the list. A managed
Postgres that scales to zero bills for being awake, and a tab polling on an interval would
keep it awake around the clock for nobody's benefit.

### Two keys, and why

| Key | Secret? | Guards |
| --- | --- | --- |
| `API_KEY` | **No.** Inlined into the mobile bundle at build time, so anyone who unpacks the app has it. | Ingest routes. Worst case is junk reports. |
| `DASHBOARD_KEY` | **Yes.** Never shipped; typed into the dashboard by a person. | Read routes. |

The read routes return plate numbers, times and locations for identifiable vehicles.
Guarding those with the key that ships inside every install would amount to publishing
them, which is why there is a second key. `API_KEY` is still accepted on the read routes so
`curl` against your own server works, but the two rotate independently.

The dashboard keeps its key in `sessionStorage`, so it is gone when the tab closes — the
wrong thing to persist across a browser restart on an unattended machine.

### What the UI is careful about

The backend distinguishes several things that a naive list would flatten, and the page
preserves each one, because collapsing them produces a confident-looking lie:

- **"Not checked" is its own verdict.** `helmet_checked: false` means the vision model never
  answered, so `violation: false` is a default rather than a finding. Shown as *Not checked*
  with its own colour, never as "No violation".
- **"Not readable" and "Reading discarded" are different.** The first means no plate was
  found; the second means one was offered and the server refused it as untrustworthy.
  Different causes, different fixes.
- **Riders unknown is not zero riders.** A null `person_count` renders as *Riders unknown*.
- **"Verdict based on" is an evidence set**, not the frame a violation happened in. Labelled
  that way in the detail panel, for the reason given in [Which frame?](#which-frame).
- Counters show `—` until the number is actually known, not `0`.

The clean clips are where the plate diagnostics live, so **Show clips with no violation**
is how you find out *why* plates come back null — not merely a completeness toggle.

### Privacy

Plate numbers are personal data, and `violations` is a list of identifiable vehicles with
times and (eventually) locations. The page sends `noindex, nofollow` and sits behind
`DASHBOARD_KEY`; it is not a public dashboard and should not be made one.

## Vision model

`VISION_API_URL` expects an OpenAI-compatible `/chat/completions` endpoint that accepts
image parts as base64 data URLs.

If it is unset, the API still answers, but `helmetChecked` comes back `false` with
`personCount` and `plate` both `null`, and the reason in `analysis`. The app shows that as "Not checked"
rather than "No violation" — an unconfigured server must not look like a clean road.

### Hosted model (what the deployed API uses)

OpenRouter serving `qwen/qwen3-vl-235b-a22b-instruct`: $0.21/M input, $1.90/M output,
which works out near a tenth of a cent per report at the settings above. The cost is
almost all input — six frames is a few thousand input tokens against roughly a hundred
output tokens of JSON — so a model's input price is the one that matters here. That is
why this is preferred over `qwen/qwen2.5-vl-72b-instruct` at $0.80/M input.

There is currently no free Qwen-VL variant on OpenRouter, so the account needs credit.
Frames leave the machine for this, which the local option below avoids.

### Local model (Apple silicon)

Runs entirely on the machine, nothing leaves it. Set up once:

```bash
/opt/anaconda3/bin/python3 -m venv ~/.venvs/trafik-vision   # any Python >= 3.10
~/.venvs/trafik-vision/bin/pip install mlx-vlm==0.8.0
pnpm vision      # downloads ~5.3GB of weights on first run, then serves :8080
```

Then in the repo-root `.env`:

```
VISION_API_URL=http://localhost:8080/v1/chat/completions
VISION_API_MODEL=mlx-community/Qwen2.5-VL-7B-Instruct-4bit
VISION_API_TOKEN=
```

Measured on an M4 / 16GB: roughly **16s per frame**, so ~64s for the default 4 frames.
Cost is dominated by prefill over image patches, which is linear in both frame count and
pixel area — hence the two knobs below.

MLX was chosen over Ollama only because Ollama's binary is distributed from CDNs that can
be extremely slow on some connections; the model registry itself is fast. Ollama works
equally well if you can download it: point `VISION_API_URL` at
`http://localhost:11434/v1/chat/completions` and set the model to `qwen2.5vl:7b`.

### Tuning

| Variable | Default | Effect |
| --- | --- | --- |
| `VISION_MAX_FRAMES` | `4` | How many rider frames reach the vision model. |
| `VISION_FRAME_MAX_PX` | `640` | Long-edge cap applied before sending. |
| `VISION_TIMEOUT_MS` | `180000` | Abort the vision call after this long. |
| `VISION_CROP_TO_SUBJECT` | `1` | Crop frames to the vehicle and riders. `0` sends whole frames. |
| `MAX_RIDERS` | `2` | People allowed on one two-wheeler. Above this is a violation. |

Plate stage:

| Variable | Default | Effect |
| --- | --- | --- |
| `PLATE_READER` | `1` | `0` skips the stage and falls back to the combined call's plate. |
| `PLATE_READ_FRAMES` | `3` | How many plate crops get their own read. The cost knob — each is one extra call. |
| `PLATE_MIN_AGREEMENT` | `2` | Independent reads that must match exactly before a plate is reported. |
| `PLATE_CROP_MAX_PX` | `768` | Long edge the plate crop is enlarged to. |
| `PLATE_CROP_PADDING` | `0.15` | Margin around the detected plate box. |
| `PLATE_DETECT_CONFIDENCE` | `0.25` | Detector score floor. Low on purpose: a missed plate costs the report, a false positive costs one crop the prompt then declines to read. |
| `PLATE_SEARCH_PADDING` | `0.15` | Margin around the vehicle box when searching for the plate. |
| `PLATE_SEARCH_MAX_PX` | `1280` | Long-edge cap on the image handed to the detector. |

The stage adds up to `PLATE_READ_FRAMES` vision calls per report, but on small images —
a 768px crop is a few hundred input tokens against the several thousand the frame batch
costs. It runs in parallel with the helmet call, so it adds little wall-clock time.

### Models

| File | What | Source |
| --- | --- | --- |
| `models/yolov8n.onnx` | Rider/vehicle gate and subject boxes, 80 COCO classes | Ultralytics YOLOv8n |
| `models/yolo-v9-t-640-license-plates-end2end.onnx` | Plate localisation, single class | [ankandrew/open-image-models](https://github.com/ankandrew/open-image-models) (MIT), `yolo-v9-t-640-license-plates-end2end` |

Both are committed rather than downloaded at build time, and `COPY apps/web-api` in the
Dockerfile picks them up — the paths are resolved relative to the compiled module's own URL,
so they must keep the layout they have in the repo.

The plate model is exported **end2end**, meaning NMS is inside the graph: its output is
`[N, 7]` rows of `[batch_index, x1, y1, x2, y2, class_id, score]`, already suppressed,
rather than the raw anchor grid `yolov8n.onnx` returns. The class and score columns are
adjacent and the model has one class, so reading them the wrong way round would score every
detection at 0 and silently find nothing — which looks exactly like a model that does not
work. If the stage is ever ported or the weights swapped, check that ordering first.

If the weights are missing or fail to load, the stage reports itself unavailable through
`debug.plateStage.skippedReason` and the pipeline falls back to the combined call. A missing
model never turns an upload into a 500 — the helmet and rider-count verdicts do not depend
on it.

The vision defaults are sized for the local 7B model, where prefill over image patches is
the whole cost. A hosted model is fast enough to afford more — `6` / `1024` on Cloud Run,
which is what actually improves both the helmet call and the rider count.

`MAX_RIDERS` is tunable because the limit is jurisdictional, not technical: rider plus one
pillion is the common rule, but not a universal one.

## Not built yet

- **No evidence is stored.** Reports are persisted (see
  [Storing reports](#storing-reports)) but the images are not: the clip never leaves the
  phone and the frames are discarded after analysis. A violation row with no picture is
  unverifiable, which is the next thing worth fixing — object storage plus
  `file_url_path`/`thumbnail_path`, which already exist as columns.
- **No capture location.** `latitude`/`longitude` are in the schema and validated on the
  way in, but the app does not request location permission, so they are always null.
- **No thumbnails in the dashboard**, because there are no stored images to show. This is
  the same gap as above and the main thing keeping the dashboard from being genuinely
  useful: a row you cannot look at cannot be checked.
- **No map**, pending capture coordinates.
- The analysis is synchronous, so a request is held open for the whole model round trip.
- **No user accounts.** `DASHBOARD_KEY` is one shared password, so `captured_by` records a
  claim rather than a verified identity, and the dashboard cannot tell who is looking.
