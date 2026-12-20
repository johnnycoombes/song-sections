import { describe, expect, it } from "vitest";
import { encodeRekordboxLocation, formatRekordboxXml, inferRekordboxKind } from "./rekordboxXml.js";

describe("Rekordbox 7 XML exporter", () => {
  it("encodes Windows and POSIX paths matching pyrekordbox Location URI format", () => {
    expect(encodeRekordboxLocation("C:\\Music\\PioneerDJ\\Demo Track #1.mp3")).toBe(
      "file://localhost/C:/Music/PioneerDJ/Demo%20Track%20%231.mp3",
    );
    expect(encodeRekordboxLocation("/Users/dj/My Tracks/Song & Mix.wav")).toBe(
      "file://localhost/Users/dj/My%20Tracks/Song%20%26%20Mix.wav",
    );
  });

  it("infers Rekordbox Kind from file extension", () => {
    expect(inferRekordboxKind("track.wav")).toBe("WAV File");
    expect(inferRekordboxKind("track.MP3")).toBe("MP3 File");
    expect(inferRekordboxKind("track.flac")).toBe("FLAC File");
    expect(inferRekordboxKind("track.aiff")).toBe("AIFF File");
    expect(inferRekordboxKind("track.m4a")).toBe("M4A File");
  });

  it("exports Memory Cues for all sections and colored Hot Cues A-H (capped at 8) plus TEMPO and playlist", () => {
    const sections = Array.from({ length: 10 }, (_, i) => ({
      start: i * 15,
      end: (i + 1) * 15,
      label: i === 0 ? 'A - intro & "open"' : `S${i + 1} - verse`,
      color: i === 0 ? 0x5c9ce6 : 0xffb901,
    }));

    const xml = formatRekordboxXml({
      trackName: "Demo & Track",
      audioFilePath: "C:\\Music\\Demo & Track.wav",
      durationSec: 150,
      sections,
      bpm: 128,
      downbeats: [0.125, 2.0],
      fileSizeBytes: 12345678,
      keyInNames: false,
    });

    expect(xml).toContain('<DJ_PLAYLISTS Version="1.0.0">');
    expect(xml).toContain('Name="Demo &amp; Track"');
    expect(xml).toContain('Kind="WAV File"');
    expect(xml).toContain('Size="12345678"');
    expect(xml).toContain('TotalTime="150"');
    expect(xml).toContain('AverageBpm="128.00"');
    expect(xml).toContain('Location="file://localhost/C:/Music/Demo%20%26%20Track.wav"');
    expect(xml).toContain('<TEMPO Inizio="0.125" Bpm="128.00" Metro="4/4" Battito="1"/>');

    // 10 memory cues (Num="-1")
    const memMatches = xml.match(/Num="-1"/g) ?? [];
    expect(memMatches).toHaveLength(10);

    // 8 hot cues (Num="0" .. Num="7"), none for Num="8"
    for (let i = 0; i < 8; i++) {
      expect(xml).toContain(`Num="${i}"`);
    }
    expect(xml).not.toContain('Num="8"');
    expect(xml).toContain('Name="A - intro &amp; &quot;open&quot;" Type="0" Start="0.000" Num="0" Red="92" Green="156" Blue="230"');
    expect(xml).toContain('<NODE Name="Song Sections" Type="1" KeyType="0" Entries="1">');
    expect(xml).toContain('<TRACK Key="1"/>');
  });
});
