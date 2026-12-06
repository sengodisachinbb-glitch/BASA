import { useAppSettings, type AppSettingsData, type EqPresetId } from '@/state/appSettings';
import { EQ_SLOTS, FLAT_CURVE, manualCurve, toneCurve, type EqCurve } from './equalizerPresets';

export interface DeckAutomixFilterState {
  gain: number;
  lowpassHz: number;
  highpassHz: number;
  echoWet: number;
}

interface DeckNodes {
  audio: HTMLAudioElement;
  source: MediaElementAudioSourceNode;
  mixGain: GainNode;
  lowpass: BiquadFilterNode;
  highpass: BiquadFilterNode;
  echoSend: GainNode;
}

const TIME_CONSTANT = 0.025;

class BasaDspEngine {
  private ctx: AudioContext | null = null;
  private decks: DeckNodes[] = [];
  private preampGain: GainNode | null = null;
  private eqFilters: BiquadFilterNode[] = [];
  private spatialDry: GainNode | null = null;
  private spatialWet: GainNode | null = null;
  private balanceLeft: GainNode | null = null;
  private balanceRight: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private echoDelay: DelayNode | null = null;
  private echoFeedback: GainNode | null = null;
  private attachedElements = new WeakSet<HTMLAudioElement>();
  private unsubSettings: (() => void) | null = null;
  private trackLoudnessGain = 1.0;
  private silenceTimer: number | null = null;
  private silenceSampleBuf: Float32Array<ArrayBuffer> | null = null;
  private inSilenceBoost = false;

  attachDecks(audioElements: [HTMLAudioElement, HTMLAudioElement]): void {
    if (typeof window === 'undefined') return;
    if (this.decks.length === 2 && this.attachedElements.has(audioElements[0])) return;

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx({ latencyHint: 'playback' });
    }
    const ctx = this.ctx;

    this.preampGain = ctx.createGain();
    this.eqFilters = EQ_SLOTS.map((slot) => {
      const f = ctx.createBiquadFilter();
      f.type = slot.kind;
      f.frequency.value = slot.frequencyHz;
      f.Q.value = 0.707;
      f.gain.value = 0;
      return f;
    });

    // Shared echo bus for Automix ECHO_RIDE
    this.echoDelay = ctx.createDelay(1.0);
    this.echoDelay.delayTime.value = 0.36;
    this.echoFeedback = ctx.createGain();
    this.echoFeedback.gain.value = 0.38;
    const echoFilter = ctx.createBiquadFilter();
    echoFilter.type = 'lowpass';
    echoFilter.frequency.value = 2800;
    this.echoDelay.connect(echoFilter);
    echoFilter.connect(this.echoFeedback);
    this.echoFeedback.connect(this.echoDelay);
    this.echoDelay.connect(this.preampGain);

    // Build EQ filter cascade
    this.preampGain.connect(this.eqFilters[0]!);
    for (let i = 0; i < this.eqFilters.length - 1; i++) {
      this.eqFilters[i]!.connect(this.eqFilters[i + 1]!);
    }
    const eqTail = this.eqFilters[this.eqFilters.length - 1]!;

    // Spatial crossfeed + mid/side matrix
    const spatialSplitter = ctx.createChannelSplitter(2);
    const spatialMerger = ctx.createChannelMerger(2);
    this.spatialDry = ctx.createGain();
    this.spatialWet = ctx.createGain();
    this.spatialDry.gain.value = 1;
    this.spatialWet.gain.value = 0;

    eqTail.connect(this.spatialDry);

    const crossDelayL = ctx.createDelay(0.05);
    const crossDelayR = ctx.createDelay(0.05);
    crossDelayL.delayTime.value = 0.00032;
    crossDelayR.delayTime.value = 0.00032;
    const crossLpfL = ctx.createBiquadFilter();
    const crossLpfR = ctx.createBiquadFilter();
    crossLpfL.type = 'lowpass';
    crossLpfR.type = 'lowpass';
    crossLpfL.frequency.value = 1600;
    crossLpfR.frequency.value = 1600;
    const crossGain = ctx.createGain();
    crossGain.gain.value = 0.38;

    eqTail.connect(spatialSplitter);
    // Dry + ambient delayed crossfeed L/R
    spatialSplitter.connect(spatialMerger, 0, 0);
    spatialSplitter.connect(spatialMerger, 1, 1);
    spatialSplitter.connect(crossLpfL, 1);
    crossLpfL.connect(crossDelayL);
    crossDelayL.connect(crossGain);
    crossGain.connect(spatialMerger, 0, 0);
    spatialSplitter.connect(crossLpfR, 0);
    crossLpfR.connect(crossDelayR);
    crossDelayR.connect(crossGain);
    crossGain.connect(spatialMerger, 0, 1);
    spatialMerger.connect(this.spatialWet);

    // Stereo L/R balance node
    const balSplitter = ctx.createChannelSplitter(2);
    const balMerger = ctx.createChannelMerger(2);
    this.balanceLeft = ctx.createGain();
    this.balanceRight = ctx.createGain();
    this.spatialDry.connect(balSplitter);
    this.spatialWet.connect(balSplitter);
    balSplitter.connect(this.balanceLeft, 0);
    balSplitter.connect(this.balanceRight, 1);
    this.balanceLeft.connect(balMerger, 0, 0);
    this.balanceRight.connect(balMerger, 0, 1);

    // Peak Limiter (transparent dynamics compressor catching boosts)
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.0;
    this.limiter.knee.value = 0.5;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.06;

    // Spectrum Analyser
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.82;

    balMerger.connect(this.limiter);
    this.limiter.connect(this.analyser);
    this.analyser.connect(ctx.destination);

    // Attach both HTMLAudioElement decks
    this.decks = audioElements.map((audio) => {
      audio.crossOrigin = 'anonymous';
      this.attachedElements.add(audio);
      const source = ctx.createMediaElementSource(audio);
      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 20;
      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 22000;
      const mixGain = ctx.createGain();
      mixGain.gain.value = 1;
      const echoSend = ctx.createGain();
      echoSend.gain.value = 0;

      source.connect(highpass);
      highpass.connect(lowpass);
      lowpass.connect(mixGain);
      mixGain.connect(this.preampGain!);
      lowpass.connect(echoSend);
      echoSend.connect(this.echoDelay!);

      return { audio, source, mixGain, lowpass, highpass, echoSend };
    });

    this.applySettings(useAppSettings.getState());
    this.unsubSettings?.();
    this.unsubSettings = useAppSettings.subscribe((s) => this.applySettings(s));
    this.startSilenceMonitor();
  }

  async resume(): Promise<void> {
    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
  }

  setDeckState(deckIndex: 0 | 1, state: Partial<DeckAutomixFilterState>): void {
    const deck = this.decks[deckIndex];
    if (!deck || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (typeof state.gain === 'number') {
      deck.mixGain.gain.setTargetAtTime(Math.max(0, Math.min(1.5, state.gain)), now, 0.015);
    }
    if (typeof state.lowpassHz === 'number') {
      deck.lowpass.frequency.setTargetAtTime(Math.max(80, Math.min(22000, state.lowpassHz)), now, 0.02);
    }
    if (typeof state.highpassHz === 'number') {
      deck.highpass.frequency.setTargetAtTime(Math.max(20, Math.min(8000, state.highpassHz)), now, 0.02);
    }
    if (typeof state.echoWet === 'number') {
      deck.echoSend.gain.setTargetAtTime(Math.max(0, Math.min(0.6, state.echoWet)), now, 0.02);
    }
  }

  setTrackLoudnessDb(loudnessDb: number | null): void {
    if (loudnessDb === null || !Number.isFinite(loudnessDb)) {
      this.trackLoudnessGain = 1.0;
    } else {
      // Target -14 LUFS playback ceiling; avoid boosting overly quiet signals more than +4 dB
      const diffDb = Math.max(-14, Math.min(4, -14 - loudnessDb));
      this.trackLoudnessGain = 10 ** (diffDb / 20);
    }
    this.applySettings(useAppSettings.getState());
  }

  async setOutputDevice(deviceId: string): Promise<void> {
    try {
      const ctx = this.ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (ctx?.setSinkId) {
        await ctx.setSinkId(deviceId);
      }
      for (const deck of this.decks) {
        const el = deck.audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
        if (el.setSinkId) await el.setSinkId(deviceId);
      }
    } catch {
      // Browsers without setSinkId fall back cleanly to OS default output
    }
  }

  applySettings(settings: AppSettingsData): void {
    const ctx = this.ctx;
    if (!ctx || !this.preampGain || this.eqFilters.length === 0) return;
    const now = ctx.currentTime;

    const curve: EqCurve = !settings.equalizerEnabled
      ? FLAT_CURVE
      : settings.equalizerMode === 'DYNAMIC'
        ? toneCurve(settings.equalizerToneX, settings.equalizerToneY, settings.equalizerFocused)
        : manualCurve(settings.equalizerBands);

    for (let i = 0; i < this.eqFilters.length; i++) {
      const f = this.eqFilters[i]!;
      f.gain.setTargetAtTime(curve.gainsDb[i] ?? 0, now, TIME_CONSTANT);
      f.Q.setTargetAtTime(curve.qs[i] ?? 0.707, now, TIME_CONSTANT);
    }

    const eqLinearPreamp = 10 ** (curve.preampDb / 20);
    const lufsMultiplier = settings.loudnessNormalization ? this.trackLoudnessGain : 1.0;
    this.preampGain.gain.setTargetAtTime(eqLinearPreamp * lufsMultiplier, now, TIME_CONSTANT);

    if (this.spatialDry && this.spatialWet) {
      this.spatialDry.gain.setTargetAtTime(settings.spatialAudio ? 0.15 : 1.0, now, TIME_CONSTANT);
      this.spatialWet.gain.setTargetAtTime(settings.spatialAudio ? 0.92 : 0.0, now, TIME_CONSTANT);
    }

    if (this.balanceLeft && this.balanceRight) {
      const bal = Math.max(-1, Math.min(1, settings.equalizerBalance));
      const left = bal <= 0 ? 1 : 1 - bal;
      const right = bal >= 0 ? 1 : 1 + bal;
      this.balanceLeft.gain.setTargetAtTime(left, now, TIME_CONSTANT);
      this.balanceRight.gain.setTargetAtTime(right, now, TIME_CONSTANT);
    }

    if (this.limiter) {
      this.limiter.threshold.setTargetAtTime(settings.peakLimiterEnabled ? -1.0 : 0.0, now, 0.02);
      this.limiter.ratio.setTargetAtTime(settings.peakLimiterEnabled ? 20 : 1, now, 0.02);
    }

    for (const deck of this.decks) {
      if (!this.inSilenceBoost) {
        deck.audio.playbackRate = Math.max(0.5, Math.min(2.0, settings.playbackSpeed || 1));
      }
    }
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  getContext(): AudioContext | null {
    return this.ctx;
  }

  private startSilenceMonitor(): void {
    if (this.silenceTimer !== null || typeof window === 'undefined') return;
    this.silenceSampleBuf = new Float32Array(1024);
    let quietStreak = 0;

    // Dual-threshold Schmitt trigger + ~600ms sustained silence requirement prevents
    // cutting soft vocals, ambient passages, or intentional short musical rests.
    const ENTER_SILENCE_DB = -54;
    const EXIT_SILENCE_DB = -45;
    const SUSTAINED_FRAMES = 6;

    this.silenceTimer = window.setInterval(() => {
      const settings = useAppSettings.getState();
      const baseSpeed = Math.max(0.5, Math.min(2.0, settings.playbackSpeed || 1));
      if (!settings.skipSilence || !this.analyser || !this.silenceSampleBuf) {
        if (this.inSilenceBoost) {
          this.inSilenceBoost = false;
          this.applySettings(settings);
        }
        quietStreak = 0;
        return;
      }

      const playing = this.decks.filter(
        (d) =>
          !d.audio.paused &&
          d.audio.currentTime > 1.0 &&
          Number.isFinite(d.audio.duration) &&
          d.audio.duration > 10 &&
          d.audio.duration - d.audio.currentTime > 1.5,
      );
      if (playing.length === 0) {
        if (this.inSilenceBoost) {
          this.inSilenceBoost = false;
          this.decks.forEach((d) => {
            d.audio.playbackRate = baseSpeed;
          });
        }
        quietStreak = 0;
        return;
      }

      this.analyser.getFloatTimeDomainData(this.silenceSampleBuf);
      let sumSq = 0;
      for (let i = 0; i < this.silenceSampleBuf.length; i++) {
        const v = this.silenceSampleBuf[i] ?? 0;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / this.silenceSampleBuf.length);
      const db = rms > 1e-6 ? 20 * Math.log10(rms) : -120;

      if (!this.inSilenceBoost) {
        if (db < ENTER_SILENCE_DB) {
          quietStreak++;
          if (quietStreak >= SUSTAINED_FRAMES) {
            this.inSilenceBoost = true;
            playing.forEach((d) => {
              d.audio.playbackRate = Math.min(2.5, Math.max(1.85, baseSpeed * 1.85));
            });
          }
        } else {
          quietStreak = 0;
        }
      } else if (db > EXIT_SILENCE_DB) {
        quietStreak = 0;
        this.inSilenceBoost = false;
        playing.forEach((d) => {
          d.audio.playbackRate = baseSpeed;
        });
      }
    }, 100);
  }
}

export const dspEngine = new BasaDspEngine();

export function currentPresetLabel(preset: EqPresetId): string {
  return preset.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
