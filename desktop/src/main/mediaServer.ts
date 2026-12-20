import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { aboutLinkUrl, OPEN_LINK_ROUTE } from "../../../src/core/about.js";
import type { HostActivity } from "../../../src/core/pace.js";
import { STRUCTURE_PROGRESS_ROUTE, type StructureProgress } from "../../../src/dialog/protocol.js";
import { AUDITION_RATE, pcm16Header } from "../../../src/structure/audition.js";
import { STEM_NAMES } from "../../../src/structure/contract.js";

const HEADER_BYTES = 44;

function queryParam(query: string, key: string): string | null {
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    if (eq < 0 || pair.slice(0, eq) !== key) continue;
    const value = pair.slice(eq + 1).replace(/\+/g, " ");
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

async function stemFrames(path: string): Promise<number | null> {
  const fh = await open(path, "r");
  try {
    const h = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await fh.read(h, 0, HEADER_BYTES, 0);
    const ok =
      bytesRead === HEADER_BYTES &&
      h.toString("ascii", 0, 4) === "RIFF" &&
      h.toString("ascii", 8, 16) === "WAVEfmt " &&
      h.readUInt16LE(20) === 1 &&
      h.readUInt16LE(22) === 2 &&
      h.readUInt32LE(24) === AUDITION_RATE &&
      h.readUInt16LE(34) === 16 &&
      h.toString("ascii", 36, 40) === "data";
    if (!ok) return null;
    const size = (await fh.stat()).size;
    return Math.floor(Math.min(h.readUInt32LE(40), size - HEADER_BYTES) / 4);
  } finally {
    await fh.close();
  }
}

async function serveStem(res: ServerResponse, path: string, query: string): Promise<void> {
  const start = queryParam(query, "start");
  const end = queryParam(query, "end");
  let frames: number | null;
  try {
    frames = await stemFrames(path);
  } catch {
    frames = null;
  }
  if (frames === null) {
    res.writeHead(404).end();
    return;
  }
  const send = (header: Buffer | null, from: number, to: number) => {
    const length = (header?.length ?? 0) + (to - from);
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": length, "Cache-Control": "no-store" });
    if (header) res.write(header);
    if (to <= from) return void res.end();
    createReadStream(path, { start: from, end: to - 1 })
      .on("error", () => res.destroy())
      .pipe(res);
  };
  if (start === null && end === null) return send(null, 0, HEADER_BYTES + 4 * frames);
  const a = Number(start ?? "x");
  const b = Number(end ?? "x");
  if (start === "" || end === "" || !Number.isFinite(a) || !Number.isFinite(b)) {
    res.writeHead(400).end();
    return;
  }
  const f0 = Math.min(frames, Math.max(0, Math.round(a * AUDITION_RATE)));
  const f1 = Math.min(frames, Math.max(f0, Math.round(b * AUDITION_RATE)));
  send(pcm16Header(f1 - f0), HEADER_BYTES + 4 * f0, HEADER_BYTES + 4 * f1);
}

async function serveAudioSlice(res: ServerResponse, path: string, query: string): Promise<void> {
  let header: Buffer | null = null;
  let frames = 0;
  try {
    const fh = await open(path, "r");
    try {
      const h = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await fh.read(h, 0, HEADER_BYTES, 0);
      const channels = h.readUInt16LE(22);
      if (
        bytesRead === HEADER_BYTES &&
        h.toString("ascii", 0, 4) === "RIFF" &&
        h.toString("ascii", 8, 16) === "WAVEfmt " &&
        h.readUInt16LE(20) === 1 &&
        channels > 0 &&
        h.readUInt32LE(24) > 0 &&
        h.readUInt16LE(34) === 16 &&
        h.toString("ascii", 36, 40) === "data"
      ) {
        header = h;
        frames = Math.floor(Math.min(h.readUInt32LE(40), (await fh.stat()).size - HEADER_BYTES) / (2 * channels));
      }
    } finally {
      await fh.close();
    }
  } catch {
    header = null;
  }
  if (!header) {
    res.writeHead(404).end();
    return;
  }
  const start = queryParam(query, "start");
  const end = queryParam(query, "end");
  const a = Number(start ?? "x");
  const b = Number(end ?? "x");
  if (start === "" || end === "" || !Number.isFinite(a) || !Number.isFinite(b)) {
    res.writeHead(400).end();
    return;
  }
  const rate = header.readUInt32LE(24);
  const frameBytes = 2 * header.readUInt16LE(22);
  const f0 = Math.min(frames, Math.max(0, Math.round(a * rate)));
  const f1 = Math.min(frames, Math.max(f0, Math.round(b * rate)));
  const data = (f1 - f0) * frameBytes;
  const h = Buffer.from(header);
  h.writeUInt32LE(36 + data, 4);
  h.writeUInt32LE(data, 40);
  res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": HEADER_BYTES + data, "Cache-Control": "no-store" });
  res.write(h);
  if (data === 0) return void res.end();
  createReadStream(path, { start: HEADER_BYTES + f0 * frameBytes, end: HEADER_BYTES + f1 * frameBytes - 1 })
    .on("error", () => res.destroy())
    .pipe(res);
}

export interface ActiveMedia {
  mediaId: string;
  audioPath: string;
  stemsDir: string | null;
}

export interface DesktopMediaServer {
  baseUrl: string;
  setMedia(media: ActiveMedia | null): void;
  registerDecodeSlot(id: string, inputPath: string, outputPath: string): { fileUrl: string; uploadUrl: string };
  clearDecodeSlot(id: string): void;
  close(): Promise<void>;
}

/**
 * Persistent loopback HTTP server for the standalone desktop app.
 * Serves the renderer HTML, full/sliced preview audio and kept stems, background Structure progress,
 * and allowlisted About external links.
 */
export async function startDesktopMediaServer(opts: {
  html: string;
  activity: HostActivity;
  structureProgress: () => StructureProgress;
  openUrl: (url: string) => Promise<boolean>;
}): Promise<DesktopMediaServer> {
  const token = randomBytes(16).toString("hex");
  const prefix = `/${token}`;
  const page = Buffer.from(opts.html, "utf8");
  let active: ActiveMedia | null = null;
  const decodeSlots = new Map<string, { inputPath: string; outputPath: string }>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? "";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx < 0 ? rawUrl : rawUrl.slice(0, qIdx);
    const query = qIdx < 0 ? "" : rawUrl.slice(qIdx + 1);

    if (!pathname.startsWith(`${prefix}/`)) {
      res.writeHead(404).end();
      return;
    }
    const rel = pathname.slice(prefix.length + 1);

    // Web Audio fallback decode upload (PUT)
    if (req.method === "PUT" && rel.startsWith("decoded/")) {
      const id = rel.slice("decoded/".length);
      const slot = decodeSlots.get(id);
      if (!slot) {
        res.writeHead(404).end();
        return;
      }
      try {
        await pipeline(req, createWriteStream(slot.outputPath));
        res.writeHead(204).end();
      } catch {
        res.writeHead(500).end();
      }
      return;
    }

    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }

    // Background Structure progress poll (does not count as foreground activity).
    if (rel === STRUCTURE_PROGRESS_ROUTE) {
      const body = Buffer.from(JSON.stringify(opts.structureProgress()), "utf8");
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length, "Cache-Control": "no-store" });
      res.end(body);
      return;
    }

    const done = opts.activity.begin();
    res.once("close", done);
    res.once("finish", done);

    if (rel === "" || rel === "index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": page.length, "Cache-Control": "no-store" });
      res.end(page);
      return;
    }

    if (rel === "ready" || rel === "alive") {
      res.writeHead(204, { "Cache-Control": "no-store" }).end();
      return;
    }

    if (rel === OPEN_LINK_ROUTE) {
      const key = queryParam(query, "to");
      const url = key ? aboutLinkUrl(key) : null;
      if (!url) {
        res.writeHead(404).end();
        return;
      }
      const ok = await opts.openUrl(url).catch(() => false);
      res.writeHead(ok ? 204 : 502, { "Cache-Control": "no-store" }).end();
      return;
    }

    if (rel.startsWith("raw/")) {
      const id = rel.slice("raw/".length);
      const slot = decodeSlots.get(id);
      if (!slot) {
        res.writeHead(404).end();
        return;
      }
      try {
        const { size } = await stat(slot.inputPath);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": size, "Cache-Control": "no-store" });
        createReadStream(slot.inputPath)
          .on("error", () => res.destroy())
          .pipe(res);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }

    // Media routes: media/<mediaId>/audio.wav and media/<mediaId>/stems/<stem>.wav
    if (rel.startsWith("media/") && active) {
      const rest = rel.slice("media/".length);
      const slash = rest.indexOf("/");
      const id = slash < 0 ? rest : rest.slice(0, slash);
      const sub = slash < 0 ? "" : rest.slice(slash + 1);
      if (id !== active.mediaId) {
        res.writeHead(404).end();
        return;
      }
      if (sub === "audio.wav") {
        if (queryParam(query, "start") !== null || queryParam(query, "end") !== null) {
          await serveAudioSlice(res, active.audioPath, query);
          return;
        }
        try {
          const { size } = await stat(active.audioPath);
          res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": size, "Cache-Control": "no-store" });
          createReadStream(active.audioPath)
            .on("error", () => res.destroy())
            .pipe(res);
        } catch {
          res.writeHead(404).end();
        }
        return;
      }
      if (sub.startsWith("stems/") && active.stemsDir) {
        const stemFile = sub.slice("stems/".length);
        const stem = stemFile.endsWith(".wav") ? stemFile.slice(0, -4) : "";
        if ((STEM_NAMES as readonly string[]).includes(stem)) {
          await serveStem(res, join(active.stemsDir, `${stem}.wav`), query);
          return;
        }
      }
    }

    res.writeHead(404).end();
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}${prefix}/`;

  return {
    baseUrl,
    setMedia(media) {
      active = media;
    },
    registerDecodeSlot(id, inputPath, outputPath) {
      decodeSlots.set(id, { inputPath, outputPath });
      return {
        fileUrl: `${baseUrl}raw/${id}`,
        uploadUrl: `${baseUrl}decoded/${id}`,
      };
    },
    clearDecodeSlot(id) {
      decodeSlots.delete(id);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
