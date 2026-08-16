import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ffmpeg from 'fluent-ffmpeg';

const require = createRequire(import.meta.url);
// ffmpeg-static's .d.ts declares an ESM default export, but the package is plain
// CommonJS (module.exports = path) — require() returns the path directly at runtime.
const ffmpegPath = require('ffmpeg-static') as unknown as string | null;
// ffprobe-static exports { path: string } — fluent-ffmpeg needs ffprobe (not just ffmpeg)
// to read video duration for evenly-spaced screenshots. Without setting this explicitly,
// it falls back to searching PATH, which only happens to work on machines with a system
// ffprobe already installed (e.g. local dev via Homebrew) and fails in minimal containers.
// ffprobe-static@3.1.0's darwin/arm64 binary is mislabeled (it's actually an x86_64 build
// and fails to spawn on Apple Silicon) — fall back to a system ffprobe on that combo only.
const isBrokenDarwinArm64 = process.platform === 'darwin' && process.arch === 'arm64';
const ffprobePath = isBrokenDarwinArm64
  ? null
  : (require('ffprobe-static') as unknown as { path: string }).path;

if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
}
if (ffprobePath) {
  ffmpeg.setFfprobePath(ffprobePath);
}

export class FrameExtractorService {
  async extractFrames(videoPath: string, frameCount: number): Promise<Buffer[]> {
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
