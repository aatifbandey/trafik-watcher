import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ffmpeg from 'fluent-ffmpeg';

const require = createRequire(import.meta.url);
// ffmpeg-static's .d.ts declares an ESM default export, but the package is plain
// CommonJS (module.exports = path) — require() returns the path directly at runtime.
const ffmpegPath = require('ffmpeg-static') as unknown as string | null;

if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath);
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
