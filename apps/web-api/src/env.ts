import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Loads the repo-root .env, and must be imported before anything that reads process.env.
 *
 * This lives in its own module for a reason. ES module imports are fully evaluated before
 * the body of the module that imports them, so calling dotenv's config() inside index.ts
 * runs too late for any imported module that reads process.env while being initialised —
 * for example a class field like `private readonly apiUrl = process.env.VISION_API_URL`.
 * Those reads happened before the file was loaded and silently saw undefined, which looked
 * exactly like "the server is not configured".
 *
 * Importing this module first makes the load a side effect that is guaranteed to run
 * before the other imports are evaluated.
 *
 * The path is resolved explicitly because .env sits at the monorepo root, while pnpm sets
 * cwd to apps/web-api — dotenv's default lookup uses cwd and would miss it.
 */
config({ path: path.resolve(__dirname, '../../../.env') });
