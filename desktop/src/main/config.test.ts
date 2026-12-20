import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearStorageCache,
  inspectStorageUsage,
  loadDesktopConfig,
  migrateStorageData,
  resolveStorageDir,
  saveDesktopConfig,
} from "./config.js";

describe("desktop cache folder config and migration", () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length > 0) {
      await rm(temps.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "ss-config-test-"));
    temps.push(dir);
    return dir;
  }

  it("loads default config when missing and persists custom cacheDir", async () => {
    const userData = await makeTempDir();
    const custom = join(userData, "custom-cache");

    const initial = await loadDesktopConfig(userData);
    expect(initial).toEqual({ cacheDir: null });
    expect(resolveStorageDir(userData, initial)).toBe(resolve(userData));

    await saveDesktopConfig(userData, { cacheDir: custom });
    const loaded = await loadDesktopConfig(userData);
    expect(loaded.cacheDir).toBe(resolve(custom));
    expect(resolveStorageDir(userData, loaded)).toBe(resolve(custom));

    await saveDesktopConfig(userData, { cacheDir: null });
    const reset = await loadDesktopConfig(userData);
    expect(reset).toEqual({ cacheDir: null });
  });

  it("reports storage usage and clears cache/stems while keeping models", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "cache", "cue-dsp-1"), { recursive: true });
    await mkdir(join(dir, "stems", "abc"), { recursive: true });
    await mkdir(join(dir, "models", "allin1-htdemucs-hf-v1"), { recursive: true });

    await writeFile(join(dir, "cache", "cue-dsp-1", "a.json"), "12345");
    await writeFile(join(dir, "stems", "abc", "drums.wav"), "1234567890");
    await writeFile(join(dir, "models", "allin1-htdemucs-hf-v1", "m.weights"), "12345678901234567890");

    const before = await inspectStorageUsage(dir);
    expect(before.cacheBytes).toBe(5);
    expect(before.stemsBytes).toBe(10);
    expect(before.modelsBytes).toBe(20);
    expect(before.totalBytes).toBe(35);

    const cleared = await clearStorageCache(dir);
    expect(cleared).toBe(15);

    const after = await inspectStorageUsage(dir);
    expect(after.cacheBytes).toBe(0);
    expect(after.stemsBytes).toBe(0);
    expect(after.modelsBytes).toBe(20);
    expect(existsSync(join(dir, "models", "allin1-htdemucs-hf-v1", "m.weights"))).toBe(true);
  });

  it("migrates cache, stems, and models to a new folder and rejects nested migration", async () => {
    const fromDir = await makeTempDir();
    const toDir = await makeTempDir();

    await mkdir(join(fromDir, "cache"), { recursive: true });
    await mkdir(join(fromDir, "models"), { recursive: true });
    await writeFile(join(fromDir, "cache", "entry.json"), '{"ok":true}');
    await writeFile(join(fromDir, "models", "graph.onnx"), "onnx-bytes");

    await expect(migrateStorageData(fromDir, join(fromDir, "cache", "nested"))).rejects.toThrow(/subfolder/i);

    const res = await migrateStorageData(fromDir, toDir);
    expect(res.movedDirs).toEqual(["cache", "models"]);
    expect(existsSync(join(fromDir, "cache"))).toBe(false);
    expect(existsSync(join(fromDir, "models"))).toBe(false);
    expect(await readFile(join(toDir, "cache", "entry.json"), "utf8")).toBe('{"ok":true}');
    expect(await readFile(join(toDir, "models", "graph.onnx"), "utf8")).toBe("onnx-bytes");

    const noop = await migrateStorageData(toDir, toDir);
    expect(noop.movedDirs).toEqual([]);
  });
});
