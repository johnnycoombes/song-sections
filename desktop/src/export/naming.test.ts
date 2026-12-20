import { describe, expect, it } from "vitest";
import { padIndex, rgbHex, safeFileName, uniqueFileNames } from "./naming.js";

describe("export naming helpers", () => {
  it("sanitizes Windows-illegal characters and reserved device names", () => {
    expect(safeFileName('A: Chorus / "Live" *?<>|')).toBe("A_ Chorus _ _Live_ _____");
    expect(safeFileName("   ...   ")).toBe("Untitled");
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("aux")).toBe("_aux");
    expect(safeFileName("NUL")).toBe("_NUL");
    expect(safeFileName("track.")).toBe("track");
  });

  it("deduplicates names case-insensitively for Windows NTFS", () => {
    expect(uniqueFileNames(["Chorus", "chorus", "CHORUS", "Verse"])).toEqual([
      "Chorus.wav",
      "chorus (2).wav",
      "CHORUS (3).wav",
      "Verse.wav",
    ]);
  });

  it("pads 1-based indices cleanly", () => {
    expect(padIndex(0, 8)).toBe("01");
    expect(padIndex(9, 12)).toBe("10");
    expect(padIndex(0, 120)).toBe("001");
  });

  it("formats 24-bit RGB hex strings", () => {
    expect(rgbHex(0x5c9ce6)).toBe("#5C9CE6");
    expect(rgbHex(0x0000ff)).toBe("#0000FF");
  });
});
