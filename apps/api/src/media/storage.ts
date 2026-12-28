import { constants } from "node:fs";
import { mkdir, open, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { config } from "../config.js";
import { ApiError } from "../errors.js";
import { MAX_IMAGE_BYTES } from "./images.js";

const storageKeyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

export function resolveStoragePath(directory: string, storageKey: string): string {
  if (!storageKeyPattern.test(storageKey)) throw new Error("Invalid server storage key");
  const root = resolve(directory);
  const candidate = resolve(root, storageKey);
  if (dirname(candidate) !== root) throw new Error("Storage path escaped its root");
  return candidate;
}

async function storagePath(storageKey: string): Promise<string> {
  await mkdir(config.UPLOAD_DIR, { recursive: true, mode: 0o700 });
  return resolveStoragePath(await realpath(config.UPLOAD_DIR), storageKey);
}

export async function writeCandidate(storageKey: string, bytes: Buffer): Promise<void> {
  await writeFile(await storagePath(storageKey), bytes, { flag: "wx", mode: 0o600 });
}

/** Only call for this request's fresh candidate after proving it has no DB row. */
export async function removeCandidate(storageKey: string): Promise<void> {
  try { await unlink(await storagePath(storageKey)); }
  catch (error) { if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error; }
}

export async function readStoredImage(storageKey: string, expectedSize: number): Promise<Buffer> {
  try {
    const handle = await open(await storagePath(storageKey), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== expectedSize || stat.size < 1 || stat.size > MAX_IMAGE_BYTES) throw new Error("Stored image unavailable");
      return await handle.readFile();
    } finally { await handle.close(); }
  } catch {
    throw new ApiError(404, "RESOURCE_NOT_FOUND", "Зображення не знайдено.");
  }
}
