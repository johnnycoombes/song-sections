import type { BeatEntry } from "../shared/beatgrid.js";

/**
 * Sample-accurate Web Audio playback + 100 ms lookahead metronome click engine
 * (ported from beatgrid-studio).
 *
 * Streams audio from the local DesktopMediaServer (`media/<id>/audio.wav`) through
 * a Web Audio GainNode paired with an oscillator-synthesized DJ cue click locked to
 * the live edited BeatGrid.
 */
export class AudioMetronomeEngine {
  private audioEl: HTMLAudioElement;
  private ctx: AudioContext | null = null;
  private mediaSource: MediaElementAudioSourceNode | null = null;
  private musicGain: GainNode | null = null;
  private clickGain: GainNode | null = null;

  private schedulerTimer: number | null = null;
  private lastScheduledBeatIndex = -1;
  private getBeats: () => readonly BeatEntry[] = () => [];
  private metronomeEnabled = true;
  private clickVolume = 0.65;
  private musicVolume = 0.85;
  private loopRange: [number, number] | null = null;
  private loadedUrl = "";

  constructor() {
    this.audioEl = new Audio();
    this.audioEl.crossOrigin = "anonymous";
    this.audioEl.preload = "auto";
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = this.musicVolume;
      this.clickGain = this.ctx.createGain();
      this.clickGain.gain.value = this.clickVolume;

      this.mediaSource = this.ctx.createMediaElementSource(this.audioEl);
      this.mediaSource.connect(this.musicGain);
      this.musicGain.connect(this.ctx.destination);
      this.clickGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public setBeatsProvider(provider: () => readonly BeatEntry[]): void {
    this.getBeats = provider;
  }

  public loadTrack(url: string): void {
    if (this.loadedUrl === url) return;
    this.pause();
    this.loadedUrl = url;
    this.audioEl.src = url;
    this.audioEl.load();
    this.lastScheduledBeatIndex = -1;
  }

  public async play(): Promise<void> {
    if (!this.loadedUrl) return;
    this.ensureContext();
    this.syncBeatCursor(this.audioEl.currentTime);
    await this.audioEl.play();
    this.startScheduler();
  }

  public pause(): void {
    this.audioEl.pause();
    this.stopScheduler();
  }

  public isPlaying(): boolean {
    return !this.audioEl.paused && !this.audioEl.ended;
  }

  public getCurrentTime(): number {
    return this.audioEl.currentTime || 0;
  }

  public getDuration(): number {
    return Number.isFinite(this.audioEl.duration) ? this.audioEl.duration : 0;
  }

  public seek(seconds: number): void {
    const dur = this.getDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, seconds) : seconds);
    this.audioEl.currentTime = clamped;
    this.syncBeatCursor(clamped);
  }

  public setMetronomeEnabled(enabled: boolean): void {
    this.metronomeEnabled = enabled;
    if (enabled && this.isPlaying()) {
      this.syncBeatCursor(this.audioEl.currentTime);
    }
  }

  public setClickVolume(volume: number): void {
    this.clickVolume = Math.max(0, Math.min(1, volume));
    if (this.clickGain && this.ctx) {
      this.clickGain.gain.setTargetAtTime(this.clickVolume, this.ctx.currentTime, 0.01);
    }
  }

  public setMusicVolume(volume: number): void {
    this.musicVolume = Math.max(0, Math.min(1, volume));
    if (this.musicGain && this.ctx) {
      this.musicGain.gain.setTargetAtTime(this.musicVolume, this.ctx.currentTime, 0.01);
    }
  }

  public setLoopRange(range: [number, number] | null): void {
    this.loopRange = range;
  }

  public onEnded(cb: () => void): () => void {
    const handler = () => {
      this.stopScheduler();
      cb();
    };
    this.audioEl.addEventListener("ended", handler);
    return () => this.audioEl.removeEventListener("ended", handler);
  }

  /** Re-sync scheduler cursor after seeking or live beatgrid edits. */
  public syncBeatCursor(currentTime: number): void {
    const beats = this.getBeats();
    let idx = -1;
    for (let i = 0; i < beats.length; i++) {
      if (beats[i].time < currentTime - 0.005) {
        idx = i;
      } else {
        break;
      }
    }
    this.lastScheduledBeatIndex = idx;
  }

  private startScheduler(): void {
    if (this.schedulerTimer !== null) return;
    this.schedulerTimer = window.setInterval(() => this.tickScheduler(), 20);
  }

  private stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private tickScheduler(): void {
    if (!this.isPlaying()) return;
    const nowMedia = this.audioEl.currentTime;

    // Optional 4-bar audition loop
    if (this.loopRange) {
      const [loopStart, loopEnd] = this.loopRange;
      if (nowMedia >= loopEnd - 0.015 || nowMedia < loopStart - 0.25) {
        this.seek(loopStart);
        return;
      }
    }

    if (!this.metronomeEnabled || !this.ctx || !this.clickGain) return;

    const beats = this.getBeats();
    if (beats.length === 0) return;

    const lookahead = 0.1; // 100 ms lookahead window
    const nowCtx = this.ctx.currentTime;

    if (
      this.lastScheduledBeatIndex >= beats.length ||
      (this.lastScheduledBeatIndex >= 0 && beats[this.lastScheduledBeatIndex].time > nowMedia + lookahead)
    ) {
      this.syncBeatCursor(nowMedia);
    }

    let nextIdx = this.lastScheduledBeatIndex + 1;
    while (nextIdx < beats.length) {
      const beat = beats[nextIdx];
      const delta = beat.time - nowMedia;
      if (delta > lookahead) break;
      if (delta >= -0.02) {
        const scheduleAt = Math.max(nowCtx, nowCtx + delta);
        this.triggerClick(scheduleAt, beat.bar === 1);
      }
      this.lastScheduledBeatIndex = nextIdx;
      nextIdx++;
    }
  }

  /** Synthesize a tight, transient-rich DJ cue click (accented high woodblock on bar 1). */
  private triggerClick(when: number, isDownbeat: boolean): void {
    if (!this.ctx || !this.clickGain) return;

    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();

    osc.type = isDownbeat ? "triangle" : "sine";
    const startFreq = isDownbeat ? 1760 : 1046;
    const endFreq = isDownbeat ? 1180 : 740;
    osc.frequency.setValueAtTime(startFreq, when);
    osc.frequency.exponentialRampToValueAtTime(endFreq, when + 0.022);

    const peak = isDownbeat ? 0.95 : 0.58;
    env.gain.setValueAtTime(0.0001, when);
    env.gain.linearRampToValueAtTime(peak, when + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, when + (isDownbeat ? 0.048 : 0.032));

    osc.connect(env);
    env.connect(this.clickGain);

    osc.start(when);
    osc.stop(when + 0.055);
  }

  public dispose(): void {
    this.stopScheduler();
    this.audioEl.pause();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
