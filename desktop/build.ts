import * as esbuild from "esbuild";
import sveltePlugin from "esbuild-svelte";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { isShippedNativeFile } from "../src/structure/nativeFiles.js";

const production = process.argv.includes("--production");
const nodeModules = path.resolve("node_modules");

// Pass 1: Bundle the standalone Svelte 5 renderer into a single HTML file.
const renderer = await esbuild.build({
  entryPoints: ["src/renderer/main.ts"],
  outdir: "dist/renderer",
  write: false,
  bundle: true,
  format: "iife",
  platform: "browser",
  nodePaths: [nodeModules],
  plugins: [sveltePlugin()],
  conditions: ["svelte", "browser"],
  logLevel: "info",
  minify: production,
  define: { __DEV__: String(!production) },
});

const js = renderer.outputFiles.find((f) => f.path.endsWith(".js"))?.text ?? "";
const css = renderer.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
const html = fs
  .readFileSync("src/renderer/index.html", "utf8")
  .replace("<!--STYLE-->", () => css)
  .replace("<!--BUNDLE-->", () => js.replace(/<\/script/gi, "<\\/script"));
fs.mkdirSync("dist/renderer", { recursive: true });
fs.writeFileSync("dist/renderer/index.html", html);

// Pass 2a: Bundle Electron main process (CommonJS).
await esbuild.build({
  entryPoints: ["src/main/index.ts"],
  outfile: "dist/main.cjs",
  bundle: true,
  format: "cjs",
  platform: "node",
  nodePaths: [nodeModules],
  external: ["electron", "ffmpeg-static", "rbox-js"],
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  define: { __DEV__: String(!production) },
});

// Pass 2b: Bundle Electron preload script (CommonJS).
await esbuild.build({
  entryPoints: ["src/preload/index.ts"],
  outfile: "dist/preload.cjs",
  bundle: true,
  format: "cjs",
  platform: "node",
  nodePaths: [nodeModules],
  external: ["electron"],
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
});

// Pass 3a: Stage CPU-only ONNX Runtime and rbox-js native binaries into desktop/native/ (shipped in resources/native).
const targetArg = process.argv.find((a) => a.startsWith("--ort-target="))?.slice("--ort-target=".length);
const ortTargets = (targetArg ?? `${process.platform}-${process.arch}`).split(",");
const binDirs = ortTargets.map((t) => {
  const [targetPlatform, targetArch] = t.split("-");
  const binDir = path.join("bin", "napi-v6", targetPlatform, targetArch);
  if (!fs.existsSync(path.join(nodeModules, "onnxruntime-node", binDir))) {
    throw new Error(`onnxruntime-node ships no binary for ${targetPlatform}-${targetArch} (${binDir})`);
  }
  return binDir;
});

const staging = "native.tmp";
const nativeModules = path.join(staging, "node_modules");
fs.rmSync(staging, { recursive: true, force: true });
const copyFiltered = (from: string, to: string) => fs.cpSync(from, to, { recursive: true, filter: isShippedNativeFile });
for (const pkg of ["onnxruntime-node", "onnxruntime-common"]) {
  const from = path.join(nodeModules, pkg);
  const to = path.join(nativeModules, pkg);
  for (const entry of ["package.json", "dist", "lib"]) {
    const src = path.join(from, entry);
    if (fs.existsSync(src)) copyFiltered(src, path.join(to, entry));
  }
}
for (const binDir of binDirs) {
  copyFiltered(path.join(nodeModules, "onnxruntime-node", binDir), path.join(nativeModules, "onnxruntime-node", binDir));
}
// Stage rbox-js and its prebuilt platform NAPI-RS addon (e.g. @dylanljones/rbox-js-win32-x64-msvc)
const rboxSrc = path.join(nodeModules, "rbox-js");
if (fs.existsSync(rboxSrc)) {
  fs.cpSync(rboxSrc, path.join(nativeModules, "rbox-js"), { recursive: true });
}
const dylanScope = path.join(nodeModules, "@dylanljones");
if (fs.existsSync(dylanScope)) {
  fs.cpSync(dylanScope, path.join(nativeModules, "@dylanljones"), { recursive: true });
}
fs.writeFileSync(path.join(staging, "package.json"), '{"private":true}\n');
fs.rmSync("native", { recursive: true, force: true });
fs.renameSync(staging, "native");

// Pass 3b: Stage static FFmpeg binary into desktop/bin/ (shipped in resources/bin) for MP3/FLAC/OGG/M4A decoding.
fs.rmSync("bin", { recursive: true, force: true });
fs.mkdirSync("bin", { recursive: true });
try {
  const req = createRequire(path.resolve("package.json"));
  const ffmpegPath = req("ffmpeg-static") as string | null;
  if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    const dest = path.join("bin", path.basename(ffmpegPath));
    fs.copyFileSync(ffmpegPath, dest);
    console.log(`Staged FFmpeg binary: ${dest}`);
  } else {
    console.warn("Warning: ffmpeg-static binary not found; app will use system ffmpeg or Web Audio fallback.");
  }
} catch (err) {
  console.warn("Warning: could not stage ffmpeg-static:", err instanceof Error ? err.message : err);
}
