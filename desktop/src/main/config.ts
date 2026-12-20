import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

export interface DesktopConfig {
  /** Custom folder for analysis cache, kept audition stems, and downloaded models. null = default userData folder. */
  cacheDir: string | null;
}

export interface StorageUsage {
  cacheBytes: number;
  stemsBytes: number;
  modelsBytes: number;
  totalBytes: number;
}

const CONFIG_FILE = "desktop-config.json";
const MIGRATABLE_DIRS = ["cache", "stems", "models"] as const;

export function normalizeDirPath(p: string): string {
  const resolved = resolve(p.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `child` is the same as or nested inside `parent`. */
export function isSameOrSubpath(parent: string, child: string): boolean {
  const a = resolve(parent);
  const b = resolve(child);
  const rel = process.platform === "win32" ? relative(a.toLowerCase(), b.toLowerCase()) : relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !/^[a-zA-Z]:/.test(rel));
}

export async function loadDesktopConfig(userDataDir: string): Promise<DesktopConfig> {
  try {
    const raw = JSON.parse(await readFile(join(userDataDir, CONFIG_FILE), "utf8")) as Partial<DesktopConfig> | null;
    const cacheDir = typeof raw?.cacheDir === "string" && raw.cacheDir.trim().length > 0 ? resolve(raw.cacheDir.trim()) : null;
    return { cacheDir };
  } catch {
    return { cacheDir: null };
  }
}

export async function saveDesktopConfig(userDataDir: string, config: DesktopConfig): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  const tmp = join(userDataDir, `${CONFIG_FILE}.${randomUUID()}.tmp`);
  const clean: DesktopConfig = {
    cacheDir: config.cacheDir && config.cacheDir.trim().length > 0 ? resolve(config.cacheDir.trim()) : null,
  };
  try {
    await writeFile(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
    await rename(tmp, join(userDataDir, CONFIG_FILE));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function resolveStorageDir(userDataDir: string, config: DesktopConfig): string {
  return config.cacheDir ? resolve(config.cacheDir) : resolve(userDataDir);
}

export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) total += await dirSize(p);
      else total += (await stat(p)).size;
    }
  } catch {
    // Directory missing or unreadable
  }
  return total;
}

export async function inspectStorageUsage(storageDir: string): Promise<StorageUsage> {
  const [cacheBytes, stemsBytes, modelsBytes] = await Promise.all([
    dirSize(join(storageDir, "cache")),
    dirSize(join(storageDir, "stems")),
    dirSize(join(storageDir, "models")),
  ]);
  return {
    cacheBytes,
    stemsBytes,
    modelsBytes,
    totalBytes: cacheBytes + stemsBytes + modelsBytes,
  };
}

/** Clears analysis caches and kept audition stems while preserving downloaded AI models. */
export async function clearStorageCache(storageDir: string): Promise<number> {
  const cacheDir = join(storageDir, "cache");
  const stemsDir = join(storageDir, "stems");
  const bytes = (await dirSize(cacheDir)) + (await dirSize(stemsDir));
  await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
  await rm(stemsDir, { recursive: true, force: true }).catch(() => undefined);
  return bytes;
}

/**
 * Moves `cache/`, `stems/`, and `models/` from `fromDir` to `toDir` safely across drives
 * (copy then remove). Throws if `toDir` is nested inside one of the migrated directories of `fromDir`.
 */
export async function migrateStorageData(fromDir: string, toDir: string): Promise<{ movedDirs: string[] }> {
  const srcRoot = resolve(fromDir);
  const dstRoot = resolve(toDir);
  if (normalizeDirPath(srcRoot) === normalizeDirPath(dstRoot)) {
    return { movedDirs: [] };
  }

  for (const name of MIGRATABLE_DIRS) {
    const src = join(srcRoot, name);
    if (existsSync(src) && isSameOrSubpath(src, dstRoot)) {
      throw new Error(`Cannot move cache into a subfolder of the existing "${name}" directory.`);
    }
  }

  await mkdir(dstRoot, { recursive: true });
  const movedDirs: string[] = [];

  for (const name of MIGRATABLE_DIRS) {
    const src = join(srcRoot, name);
    const dst = join(dstRoot, name);
    if (!existsSync(src)) continue;
    await cp(src, dst, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true }).catch(() => undefined);
    movedDirs.push(name);
  }

  return { movedDirs };
}
