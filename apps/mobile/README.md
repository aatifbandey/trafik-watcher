# Trafik Watcher — mobile app

Expo (SDK 58) React Native app. Home screen → **Report Violation** → recording of 5 to 30
seconds → frames extracted on-device → uploaded to the API's `/frames` route → verdict.

Recording starts by itself and stops at 30s. The Stop button unlocks at 5s, below which a
clip is too short to sample usefully. Frame count scales with length — 3 for a short clip,
8 for a full 30s, capped at the API's limit of 12 (`frameCountForDuration` in `src/config.ts`).

## Why frames instead of the video

A 30-second phone clip is tens of megabytes. A handful of JPEGs pulled from it are a few
hundred kilobytes, which uploads reliably on a phone connection and skips server-side
ffmpeg entirely. The API keeps its `/video-process/` route for clients that can't do this.

## Run it

1. **Start the API** from the repo root. It needs `API_KEY` set in the repo-root `.env`:

   ```bash
   pnpm start
   ```

   It binds `0.0.0.0:3000`, so it's reachable from a phone on the same Wi-Fi.

2. **Configure the app:**

   ```bash
   cd apps/mobile
   cp .env.example .env
   ```

   Set `EXPO_PUBLIC_API_URL` to your machine's LAN IP (not `localhost` — that would be the
   phone itself) and `EXPO_PUBLIC_API_KEY` to the same value as the API's `API_KEY`.

3. **Start Metro and open the app** in Expo Go on a physical device:

   ```bash
   npx expo start
   ```

   The camera does not work in a simulator — use a real phone.

## Layout

| Path | What it is |
| --- | --- |
| `src/app/_layout.tsx` | Stack navigator, dark theme |
| `src/app/index.tsx` | Home, "Report Violation" button |
| `src/app/record.tsx` | Camera; auto-starts, stoppable from 5s, stops itself at 30s |
| `src/app/review.tsx` | Extracts frames, uploads, renders the verdict |
| `src/lib/frames.ts` | On-device frame extraction (the only file touching the thumbnail lib) |
| `src/api/client.ts` | `/frames` upload |
| `src/config.ts` | Clip length bounds, frame-count scaling, JPEG quality |

## Notes and known limits

- **`expo-video-thumbnails` carries a deprecation banner.** Its replacement,
  `expo-video`'s `generateThumbnailsAsync`, returns native image handles with no file URI,
  and a URI is what a multipart upload needs. Extraction is isolated in `src/lib/frames.ts`
  so switching later is a one-file change.
- **The app is not a pnpm workspace member.** Expo's CLI breaks under pnpm's symlinked
  `node_modules`, so this package carries its own `pnpm-workspace.yaml` with
  `nodeLinker: hoisted` and installs independently. Always run `pnpm install` from
  **inside** `apps/mobile` (or `pnpm mobile:install` from the root) — running it from the
  repo root will not install this app.
- **The API key ships in the bundle.** `EXPO_PUBLIC_*` values are inlined at build time and
  are readable by anyone who unpacks the app. Move to per-device tokens before release.
- **Recordings are not uploaded or kept.** The clip stays in the OS cache directory and is
  reclaimed by the system; only the extracted frames leave the device. Nothing is persisted
  server-side yet, so there is no violation history.
- **Audio is muted,** so the microphone permission is never requested.
- **Frames upload as `expo-file-system` `File` handles, not `{ uri, name, type }`.** SDK 58's
  global `fetch` is Expo's standards-compliant implementation, which accepts only a string,
  a `Blob`, or an object exposing `bytes()`. The old React Native shape fails at runtime
  with `Unsupported FormDataPart implementation`.
