import type { KeyEstimate } from "../../../src/key/key.js";
import { keyShort } from "../../../src/key/key.js";

/** Characters disallowed in Windows/macOS file names, plus ASCII control characters. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f/\\:*?"<>|]/g;
const RESERVED_WINDOWS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const NAME_BYTES = 180;

/** Makes `text` safe as a Windows/macOS file or folder name; never empty. */
export function safeFileName(text: string, maxBytes = NAME_BYTES): string {
  let s = text.replace(UNSAFE, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (Buffer.byteLength(s) > maxBytes) {
    const chars = [...s];
    while (Buffer.byteLength(chars.join("")) > maxBytes) chars.pop();
    s = chars.join("").replace(/[. ]+$/, "");
  }
  if (!s) return "Untitled";
  if (RESERVED_WINDOWS.test(s)) return `_${s}`;
  return s;
}

/** Deduplicates file names case-insensitively (Windows NTFS is case-insensitive). */
export function uniqueFileNames(bases: string[], ext = ".wav"): string[] {
  const seen = new Map<string, number>();
  return bases.map((raw) => {
    const base = safeFileName(raw);
    const key = base.toLowerCase();
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return count === 0 ? `${base}${ext}` : `${base} (${count + 1})${ext}`;
  });
}

/** Formats a sure key estimate as short notation ("Dm"), or null if unsure/absent. */
export function sureKeyShort(estimate: KeyEstimate | null | undefined): string | null {
  return estimate?.sure ? keyShort(estimate) : null;
}

/** Pads a 1-based index to at least 2 digits (3 digits for 100+ items). */
export function padIndex(index: number, total: number): string {
  const width = Math.max(2, String(Math.max(1, total)).length);
  return String(index + 1).padStart(width, "0");
}

/** Formats 0xRRGGBB as "#RRGGBB". */
export function rgbHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}
