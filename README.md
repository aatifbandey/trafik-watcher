# Trafik Watcher

Record a short clip of a traffic violation on your phone and have it checked for two
things: a rider without a helmet, and more than two people on one two-wheeler.

```
apps/
  web-api/   Hono API — YOLOv8n gate, then a vision model for the helmet and rider count
  mobile/    Expo React Native app — records 5-30s, extracts frames on-device, uploads them
```

## How a report flows

1. The app records a clip of 5 to 30 seconds and pulls evenly spaced JPEG frames out of it
   **on the phone** — a few hundred kilobytes instead of tens of megabytes. The frame count
   scales with clip length, 3 to 12.
2. `POST /frames` runs the local YOLOv8n model over each frame. If no frame holds both a
   person and a vehicle, the request returns there and the vision model is never called.
3. The frames YOLO *did* find a rider in are downscaled and up to `VISION_MAX_FRAMES` of
   them (spread across the clip) go to the vision model in one request, which answers both
   questions at once: is a helmet being worn, and how many people are on the two-wheeler.
4. A clip is a violation if either rule is broken. `violationReasons` says which — it can
   hold both.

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

Known limitation: YOLOv8n letterboxes every frame into 640x640, so a very tall image loses
a lot of detail — a 960x2133 test photo was detected as `person` but its motorcycle was
missed, which gates the clip out as "no rider found". Portrait phone video (720x1280) is
less extreme but affected by the same thing.

## Running it

**API** (needs `.env` at the repo root — see `.env.example`):

```bash
pnpm install          # installs apps/web-api only
pnpm api              # binds 0.0.0.0:3000
pnpm vision  # run vision server
```

**Mobile app** (installs separately — see `apps/mobile/README.md` for why):

```bash
pnpm mobile:install
cd apps/mobile && cp .env.example .env   # point EXPO_PUBLIC_API_URL at your LAN IP
pnpm mobile                              # then open in Expo Go on a real phone
```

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

Put the two secrets in Secret Manager rather than in the deploy command, where they would
be visible in the console and in your shell history:

```bash
printf '%s' 'a-long-random-string'  | gcloud secrets create trafik-api-key   --data-file=-
printf '%s' 'sk-or-v1-your-key'     | gcloud secrets create openrouter-token --data-file=-
```

Then deploy. `--source .` builds on Google's amd64 workers, which avoids the architecture
trap described at the top of the `Dockerfile`:

```bash
gcloud run deploy trafik-watcher \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --cpu 2 --memory 2Gi \
  --concurrency 4 --max-instances 3 --timeout 300 \
  --set-secrets "API_KEY=trafik-api-key:latest,VISION_API_TOKEN=openrouter-token:latest" \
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
| `GET /health` | — | `{ "status": "ok" }` |
| `POST /frames` | multipart, repeated `frames` field + optional `meta` JSON | What the mobile app uses. Max 12 frames, 2 MB each, 12 MB total. |
| `POST /video-process/` | multipart, `file` field | Whole-video ingest; the server does the ffmpeg sampling. Max 2 MB, so not usable from a phone. |

Both ingest routes require an `x-api-key` header matching `API_KEY`, and both return the
same analysis shape:

```json
{
  "human": true, "ridingVehicle": true, "helmet": false, "helmetChecked": true,
  "personCount": 3, "maxRiders": 2, "overloaded": true,
  "violation": true, "violationReasons": ["no-helmet", "overloaded"],
  "confidence": 0.82, "analysis": "…", "debug": { }
}
```

`violation` is the OR of the rules; `violationReasons` is why. `personCount` is `null` and
`helmetChecked` is `false` when the vision model did not answer — in that case `violation:
false` means "not checked", not "clean".

## Vision model

`VISION_API_URL` expects an OpenAI-compatible `/chat/completions` endpoint that accepts
image parts as base64 data URLs.

If it is unset, the API still answers, but `helmetChecked` comes back `false` and
`personCount` `null`, with the reason in `analysis`. The app shows that as "Not checked"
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
| `MAX_RIDERS` | `2` | People allowed on one two-wheeler. Above this is a violation. |

The vision defaults are sized for the local 7B model, where prefill over image patches is
the whole cost. A hosted model is fast enough to afford more — `6` / `1024` on Cloud Run,
which is what actually improves both the helmet call and the rider count.

`MAX_RIDERS` is tunable because the limit is jurisdictional, not technical: rider plus one
pillion is the common rule, but not a universal one.

## Not built yet

- Nothing is persisted. No violation history, no stored evidence, no users.
- The analysis is synchronous, so a request is held open for the whole model round trip.
- One shared API key for every client; it ships inside the app bundle.
