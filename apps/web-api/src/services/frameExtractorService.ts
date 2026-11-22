import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ffmpeg from 'fluent-ffmpeg';

const require = createRequire(import.meta.url);

function staticFfmpegPath(): string | null {
  try {
    // ffmpeg-static's .d.ts declares an ESM default export, but the package is plain
    // CommonJS (module.exports = path) — require() returns the path directly at runtime.
    return (require('ffmpeg-static') as unknown as string | null) ?? null;
  } catch {
    return null;
  }
}

function staticFfprobePath(): string | null {
  try {
    // ffprobe-static exports { path: string }.
    return (require('ffprobe-static') as unknown as { path: string }).path ?? null;
  } catch {
    return null;
  }
}

/**
 * Actually runs the binary to see whether it works on this machine.
 *
 * A path existing on disk says nothing about whether it can execute: the prebuilt
 * packages have repeatedly shipped binaries for the wrong CPU (ffprobe-static@3.1.0's
 * darwin/arm64 build is an x86_64 binary, and ffmpeg-static@5.3.0 has the same problem),
 * which fails at spawn time with "Unknown system error -88".
 *
 * Probing matters more than it looks: fluent-ffmpeg spawns the binary from a deferred
 * callback and lets the spawn error propagate as a synchronous throw outside any promise
 * chain. That cannot be caught by the caller's try/catch and takes the whole process down
 * as an uncaught exception. Weeding out an unusable binary here is what keeps a single bad
 * request from killing the server.
 */
function isRunnable(binary: string | null): boolean {
  if (!binary) return false;
  try {
    const probe = spawnSync(binary, ['-version'], { stdio: 'ignore', timeout: 10_000 });
    return !probe.error && probe.status === 0;
  } catch {
    return false;
  }
}

/** First candidate that actually executes, or null when none do. */
function pickBinary(candidates: Array<string | null>): string | null {
  for (const candidate of candidates) {
    if (isRunnable(candidate)) return candidate;
  }
  return null;
}

// Prefer the bundled binary (it is the one guaranteed to exist in a minimal container),
// then fall back to whatever is on PATH, which covers local dev on machines where the
// prebuilt package shipped the wrong architecture.
const ffmpegPath = pickBinary([staticFfmpegPath(), 'ffmpeg']);
const ffprobePath = pickBinary([staticFfprobePath(), 'ffprobe']);

if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
}
// fluent-ffmpeg needs ffprobe, not just ffmpeg, to read video duration for evenly spaced
// screenshots. Without setting this explicitly it searches PATH, which only happens to
// work on machines that already have a system ffprobe installed.
if (ffprobePath) {
  ffmpeg.setFfprobePath(ffprobePath);
}

if (!ffmpegPath || !ffprobePath) {
  console.warn(
    '[frameExtractor] No working ffmpeg/ffprobe found '
      + `(ffmpeg: ${ffmpegPath ?? 'none'}, ffprobe: ${ffprobePath ?? 'none'}). `
      + 'The /video-process route will return an error; /frames is unaffected.',
  );
}

export class FrameExtractorService {
  /** Whether this instance can extract anything at all on this machine. */
  get isAvailable(): boolean {
    return Boolean(ffmpegPath && ffprobePath);
  }

  async extractFrames(videoPath: string, frameCount: number): Promise<Buffer[]> {
    if (!this.isAvailable) {
      throw new Error(
        'Server-side video decoding is unavailable: no working ffmpeg/ffprobe binary was found. '
          + 'Install ffmpeg, or have the client extract frames and post them to /frames instead.',
      );
    }

    const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'trafik-watcher-frames-'));

    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(videoPath)
          .on('end', () => resolve())
          .on('error', (error) => reject(error))
          .screenshots({
            count: frameCount,
            folder: outputDir,
            filename: 'frame-%i.jpg',
          });
      });

      const files = (await fs.readdir(outputDir)).filter((file) => file.endsWith('.jpg')).sort();
      return await Promise.all(files.map((file) => fs.readFile(path.join(outputDir, file))));
    } finally {
      await fs.rm(outputDir, { recursive: true, force: true });
    }
  }
}
