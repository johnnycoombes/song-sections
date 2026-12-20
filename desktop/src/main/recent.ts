import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RecentFile } from "../shared/ipc.js";

const FILE = "recent-files.json";
const MAX_RECENT = 12;

export async function loadRecentFiles(storageDir: string): Promise<RecentFile[]> {
  try {
    const raw = JSON.parse(await readFile(join(storageDir, FILE), "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (item): item is RecentFile =>
          item &&
          typeof item.path === "string" &&
          typeof item.name === "string" &&
          typeof item.openedAt === "number" &&
          existsSync(item.path),
      )
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export async function recordRecentFile(storageDir: string, filePath: string): Promise<RecentFile[]> {
  const existing = await loadRecentFiles(storageDir);
  const key = process.platform === "win32" ? filePath.toLowerCase() : filePath;
  const filtered = existing.filter((f) => (process.platform === "win32" ? f.path.toLowerCase() : f.path) !== key);
  const next: RecentFile[] = [{ path: filePath, name: basename(filePath), openedAt: Date.now() }, ...filtered].slice(0, MAX_RECENT);

  await mkdir(storageDir, { recursive: true });
  const tmp = join(storageDir, `${FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
    await rename(tmp, join(storageDir, FILE));
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return next;
}
