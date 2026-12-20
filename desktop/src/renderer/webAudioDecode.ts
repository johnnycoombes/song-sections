import type { DesktopApi } from "../shared/ipc.js";

function encodePcm16Wav(buf: AudioBuffer): ArrayBuffer {
  const channels = buf.numberOfChannels;
  const frames = buf.length;
  const rate = buf.sampleRate;
  const dataBytes = frames * channels * 2;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  const channelData = Array.from({ length: channels }, (_, c) => buf.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = Math.max(-1, Math.min(1, channelData[c][i]));
      view.setInt16(offset, Math.round(s < 0 ? s * 32768 : s * 32767), true);
      offset += 2;
    }
  }
  return out;
}

/** Registers the renderer-side Web Audio decode fallback when FFmpeg is unavailable. */
export function registerWebAudioFallback(api: DesktopApi): () => void {
  return api.onDecodeRequest(async ({ fileUrl, uploadUrl }) => {
    const id = uploadUrl.slice(uploadUrl.lastIndexOf("/") + 1);
    const ctx = new AudioContext();
    try {
      const res = await fetch(fileUrl, { cache: "no-store" });
      if (!res.ok) throw new Error(`Could not read audio file (HTTP ${res.status})`);
      const raw = await res.arrayBuffer();
      const decoded = await ctx.decodeAudioData(raw);
      const wav = encodePcm16Wav(decoded);
      const put = await fetch(uploadUrl, { method: "PUT", body: wav });
      if (!put.ok) throw new Error(`Could not save decoded audio (HTTP ${put.status})`);
      api.notifyDecodeComplete(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      api.notifyDecodeComplete(id, `Built-in audio decoder could not decode this file: ${msg}`);
    } finally {
      await ctx.close().catch(() => undefined);
    }
  });
}
