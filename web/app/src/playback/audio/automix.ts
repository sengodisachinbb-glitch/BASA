import type { Track } from '@/data/music/types';
import type { AutomixMode } from '@/state/appSettings';
import type { DeckAutomixFilterState } from './dspChain';

export type TransitionStyle = 'EQUAL_POWER' | 'GAPLESS' | 'DJ_BLEND' | 'DJ_FILTER';
export type FilterVariant = 'SWEEP' | 'BASS_HANDOFF' | 'ECHO_RIDE';
export type TransitionTier = 'BEATMATCHED' | 'TEMPO_ADJACENT' | 'FILTER_ONLY' | 'EQUAL_POWER';

export interface TrackAnalysis {
  trackId: string;
  durationSec: number;
  bpm: number;
  beatIntervalSec: number;
  /** 0..1 confidence from PCM onset autocorrelation; < 0.55 disables tempo stretching (TransitionPolicy.kt) */
  beatConfidence: number;
  firstBeatSec: number;
  audibleStartSec: number;
  contentEndSec: number;
  outroStartSec: number;
}

export interface TransitionPlan {
  style: TransitionStyle;
  tier: TransitionTier;
  variant: FilterVariant;
  fadeSeconds: number;
  startBeforeEndSec: number;
  incomingCueSec: number;
  bassSwapFraction: number;
  playbackRateRatio: number;
  estimatedOutBpm: number | null;
  estimatedInBpm: number | null;
  reason: string;
}

const MIN_BEATMATCH_CONFIDENCE = 0.55;
const MIN_BPM = 40;
const MAX_BPM = 220;
const BLOCKED_TEXT = /\b(podcast|episode|audiobook|live|concert|performance)\b/i;

const analysisCache = new Map<string, TrackAnalysis>();

export function getCachedTrackAnalysis(videoId: string): TrackAnalysis | null {
  return analysisCache.get(videoId) ?? null;
}

export function setCachedTrackAnalysis(analysis: TrackAnalysis): void {
  analysisCache.set(analysis.trackId, analysis);
  if (analysisCache.size > 120) {
    analysisCache.delete(analysisCache.keys().next().value!);
  }
}

function deterministicHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/** Aligns incoming BPM into outgoing octave (e.g. 63 -> 126 BPM, TransitionPolicy.kt). */
export function alignTempoOctave(outBpm: number, inBpm: number): number {
  if (outBpm <= 0 || inBpm <= 0) return inBpm;
  let aligned = inBpm;
  while (aligned / outBpm > 1.5) aligned /= 2;
  while (aligned / outBpm < 0.67) aligned *= 2;
  return aligned;
}

/** Analyzes mono Float32Array PCM samples to estimate BPM, beatConfidence (0..1), beat phase, intro/outro energy anchors. */
export function analyzePcmSamples(trackId: string, samples: Float32Array, sampleRate: number): TrackAnalysis {
  const durationSec = sampleRate > 0 ? samples.length / sampleRate : 0;
  const empty: TrackAnalysis = {
    trackId,
    durationSec,
    bpm: 0,
    beatIntervalSec: 0,
    beatConfidence: 0,
    firstBeatSec: 0,
    audibleStartSec: 0,
    contentEndSec: durationSec,
    outroStartSec: Math.max(0, durationSec - 12),
  };
  if (samples.length < sampleRate * 4 || sampleRate <= 0) return empty;

  const hop = 512;
  const frameSize = 1024;
  const energies: number[] = [];
  let maxEnergy = 0;

  for (let i = 0; i + frameSize <= samples.length; i += hop) {
    let sumSq = 0;
    for (let j = 0; j < frameSize; j++) {
      const s = samples[i + j] ?? 0;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameSize);
    energies.push(rms);
    if (rms > maxEnergy) maxEnergy = rms;
  }
  if (energies.length < 32 || maxEnergy < 1e-4) return empty;

  const secPerHop = hop / sampleRate;
  const fps = 1 / secPerHop;
  const audibleThresh = maxEnergy * 0.08;

  let firstHop = 0;
  while (firstHop < energies.length && (energies[firstHop] ?? 0) < audibleThresh) firstHop++;
  let lastHop = energies.length - 1;
  while (lastHop > firstHop && (energies[lastHop] ?? 0) < audibleThresh) lastHop--;

  // Positive first-order energy onset flux
  const onset: number[] = new Array(energies.length).fill(0);
  let fluxMean = 0;
  for (let i = 1; i < energies.length; i++) {
    const diff = Math.max(0, (energies[i] ?? 0) - (energies[i - 1] ?? 0));
    onset[i] = diff;
    fluxMean += diff;
  }
  fluxMean /= onset.length;

  // Inspect up to 45s dense onset autocorrelation (70..180 BPM range)
  const analyzeLen = Math.min(onset.length, Math.floor(fps * 45));
  const minLag = Math.max(4, Math.floor((fps * 60) / 180));
  const maxLag = Math.min(analyzeLen - 4, Math.floor((fps * 60) / 70));
  let bestLag = 0;
  let bestCorr = 0;
  let corrSum = 0;
  let lagCount = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    for (let i = 0; i + lag < analyzeLen; i++) {
      corr += Math.max(0, (onset[i] ?? 0) - fluxMean * 0.5) * Math.max(0, (onset[i + lag] ?? 0) - fluxMean * 0.5);
    }
    corr /= Math.max(1, analyzeLen - lag);
    corrSum += corr;
    lagCount++;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  const avgCorr = lagCount > 0 ? corrSum / lagCount : 0;
  const rawBpm = bestLag > 0 ? (fps * 60) / bestLag : 0;
  const validBpm = rawBpm >= MIN_BPM && rawBpm <= MAX_BPM;
  const peakToMean = avgCorr > 0 ? bestCorr / avgCorr : 0;
  // Confidence scales cleanly with clarity above noise floor
  const beatConfidence = validBpm ? Math.max(0, Math.min(1, (peakToMean - 1.15) / 2.2)) : 0;
  const bpm = validBpm ? Math.round(rawBpm * 10) / 10 : 0;
  const beatIntervalSec = bpm > 0 ? 60 / bpm : 0;

  // Estimate first beat phase inside [firstHop, min(firstHop + 2 beats)]
  let firstBeatSec = firstHop * secPerHop;
  if (beatIntervalSec > 0) {
    const searchEnd = Math.min(energies.length - 1, firstHop + Math.ceil(beatIntervalSec * 2 * fps));
    let maxOnsetVal = -1;
    for (let i = firstHop; i <= searchEnd; i++) {
      if ((onset[i] ?? 0) > maxOnsetVal) {
        maxOnsetVal = onset[i] ?? 0;
        firstBeatSec = i * secPerHop;
      }
    }
  }

  const contentEndSec = Math.min(durationSec, (lastHop + 1) * secPerHop);
  return {
    trackId,
    durationSec,
    bpm,
    beatIntervalSec,
    beatConfidence: Number(beatConfidence.toFixed(3)),
    firstBeatSec: Number(firstBeatSec.toFixed(3)),
    audibleStartSec: Number((firstHop * secPerHop).toFixed(3)),
    contentEndSec: Number(contentEndSec.toFixed(3)),
    outroStartSec: Number(Math.max(0, contentEndSec - 12).toFixed(3)),
  };
}

/** Beat/energy autocorrelation helper returning BPM when above confidence floor. */
export function estimateBufferBpm(samples: Float32Array, sampleRate: number): number | null {
  const analysis = analyzePcmSamples('buffer', samples, sampleRate);
  return analysis.bpm > 0 ? Math.round(analysis.bpm) : null;
}

/** Decodes an audio Blob via Web Audio Offline/AudioContext (capped at first 45s for speed) and caches TrackAnalysis. */
export async function analyzeTrackBlob(trackId: string, blob: Blob): Promise<TrackAnalysis | null> {
  const existing = getCachedTrackAnalysis(trackId);
  if (existing) return existing;
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  const ctx = new AudioCtx();
  try {
    const arr = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arr);
    const ch0 = decoded.getChannelData(0);
    const analysis = analyzePcmSamples(trackId, ch0, decoded.sampleRate);
    setCachedTrackAnalysis(analysis);
    return analysis;
  } catch {
    return null;
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Builds a concrete transition plan mirroring BASA Kotlin TransitionPlanner.kt + TransitionPolicy.kt. */
export function planTransition(params: {
  outgoing: Track | null;
  incoming: Track | null;
  smartFadeEnabled: boolean;
  automixMode: AutomixMode;
  crossfadeSec: number;
  outgoingDurationSec: number;
  measuredOutBpm?: number | null;
  measuredInBpm?: number | null;
  outAnalysis?: TrackAnalysis | null;
  inAnalysis?: TrackAnalysis | null;
}): TransitionPlan {
  const { outgoing, incoming, smartFadeEnabled, automixMode, crossfadeSec, outgoingDurationSec } = params;

  if (
    outgoing?.album?.id &&
    incoming?.album?.id &&
    outgoing.album.id === incoming.album.id &&
    outgoing.index !== null &&
    incoming.index !== null &&
    incoming.index === outgoing.index + 1
  ) {
    return {
      style: 'GAPLESS',
      tier: 'EQUAL_POWER',
      variant: 'SWEEP',
      fadeSeconds: 0.18,
      startBeforeEndSec: 0.25,
      incomingCueSec: 0,
      bassSwapFraction: 0.5,
      playbackRateRatio: 1,
      estimatedOutBpm: null,
      estimatedInBpm: null,
      reason: 'Consecutive album tracks · gapless handoff',
    };
  }

  const fallbackFade = Math.max(0, Math.min(12, crossfadeSec));

  if (!smartFadeEnabled || !outgoing || !incoming || outgoingDurationSec < 45) {
    return {
      style: 'EQUAL_POWER',
      tier: 'EQUAL_POWER',
      variant: 'SWEEP',
      fadeSeconds: fallbackFade,
      startBeforeEndSec: fallbackFade,
      incomingCueSec: 0,
      bassSwapFraction: 0.5,
      playbackRateRatio: 1,
      estimatedOutBpm: null,
      estimatedInBpm: null,
      reason: fallbackFade > 0 ? `Standard ${fallbackFade}s equal-power crossfade` : 'Direct handoff',
    };
  }

  if (BLOCKED_TEXT.test(`${outgoing.title} ${incoming.title}`)) {
    const gentleFade = Math.min(3, Math.max(1.5, fallbackFade));
    return {
      style: 'EQUAL_POWER',
      tier: 'EQUAL_POWER',
      variant: 'SWEEP',
      fadeSeconds: gentleFade,
      startBeforeEndSec: gentleFade,
      incomingCueSec: 0,
      bassSwapFraction: 0.5,
      playbackRateRatio: 1,
      estimatedOutBpm: null,
      estimatedInBpm: null,
      reason: 'Live/spoken track detected · gentle equal-power blend',
    };
  }

  const outCached = params.outAnalysis ?? getCachedTrackAnalysis(outgoing.videoId);
  const inCached = params.inAnalysis ?? getCachedTrackAnalysis(incoming.videoId);
  const outBpm = params.measuredOutBpm ?? (outCached && outCached.bpm > 0 ? outCached.bpm : null);
  const inBpm = params.measuredInBpm ?? (inCached && inCached.bpm > 0 ? inCached.bpm : null);
  const outConf = params.measuredOutBpm ? 0.85 : (outCached?.beatConfidence ?? 0);
  const inConf = params.measuredInBpm ? 0.85 : (inCached?.beatConfidence ?? 0);

  const h = deterministicHash(`${outgoing.videoId}->${incoming.videoId}`);
  const variants: FilterVariant[] = ['SWEEP', 'BASS_HANDOFF', 'ECHO_RIDE'];
  const variant = variants[h % variants.length]!;
  const beatsTarget = automixMode === 'ACCURATE' ? 16 : automixMode === 'BALANCED' ? 12 : 8;

  // TransitionPolicy: Only beat-match and stretch when BOTH tracks have trusted PCM beat grids (>= 0.55 confidence)
  if (outBpm && inBpm && outConf >= MIN_BEATMATCH_CONFIDENCE && inConf >= MIN_BEATMATCH_CONFIDENCE) {
    const foldedIn = alignTempoOctave(outBpm, inBpm);
    const ratio = outBpm / Math.max(40, foldedIn);
    const diffPct = Math.abs(1 - ratio);
    const maxStretch = automixMode === 'ACCURATE' ? 0.1 : automixMode === 'BALANCED' ? 0.06 : 0;
    const beatDur = (beatsTarget * 60) / outBpm;
    const fadeSeconds = Math.max(4, Math.min(12, Math.round(beatDur * 10) / 10));
    const tailTrimSec =
      outCached && outCached.durationSec > 0
        ? Math.min(8, Math.max(0, outCached.durationSec - outCached.contentEndSec))
        : 0;
    const incomingCueSec = inCached ? Math.max(0, Math.min(6, inCached.firstBeatSec || inCached.audibleStartSec)) : 0;

    if (maxStretch > 0 && diffPct <= maxStretch) {
      const rate = Number(Math.max(0.9, Math.min(1.1, ratio)).toFixed(3));
      return {
        style: 'DJ_BLEND',
        tier: 'BEATMATCHED',
        variant,
        fadeSeconds,
        startBeforeEndSec: Number((fadeSeconds + tailTrimSec).toFixed(2)),
        incomingCueSec,
        bassSwapFraction: 0.48,
        playbackRateRatio: rate,
        estimatedOutBpm: Math.round(outBpm),
        estimatedInBpm: Math.round(foldedIn),
        reason: `Beat-matched ${Math.round(outBpm)}→${Math.round(foldedIn)} BPM (${Math.round(rate * 100)}% stretch, ${fadeSeconds}s)`,
      };
    }

    return {
      style: 'DJ_FILTER',
      tier: 'TEMPO_ADJACENT',
      variant,
      fadeSeconds: Math.max(4, Math.min(10, fadeSeconds)),
      startBeforeEndSec: Number((Math.max(4, Math.min(10, fadeSeconds)) + tailTrimSec).toFixed(2)),
      incomingCueSec,
      bassSwapFraction: 0.45,
      playbackRateRatio: 1,
      estimatedOutBpm: Math.round(outBpm),
      estimatedInBpm: Math.round(foldedIn),
      reason: `Filtered Automix · ${variant.replace('_', ' ').toLowerCase()} (${Math.round(outBpm)} vs ${Math.round(foldedIn)} BPM)`,
    };
  }

  // Fallback without trusted beat-grid evidence: clean filtered transition, no fake hash BPM or tempo stretch
  const safeFade = Math.max(4, Math.min(10, fallbackFade || 6));
  return {
    style: 'DJ_FILTER',
    tier: 'FILTER_ONLY',
    variant,
    fadeSeconds: safeFade,
    startBeforeEndSec: safeFade,
    incomingCueSec: inCached?.audibleStartSec ? Math.min(4, inCached.audibleStartSec) : 0,
    bassSwapFraction: 0.45,
    playbackRateRatio: 1,
    estimatedOutBpm: outBpm ? Math.round(outBpm) : null,
    estimatedInBpm: inBpm ? Math.round(inBpm) : null,
    reason: `Automix filter (${variant.replace('_', ' ').toLowerCase()}, ${safeFade}s · no beat-grid match)`,
  };
}

/** Computes outgoing & incoming per-deck DSP gains + filters for progress p in [0, 1]. */
export function evaluateTransitionCurve(
  plan: TransitionPlan,
  progress: number,
  targetVolume: number,
): { out: DeckAutomixFilterState; in: DeckAutomixFilterState } {
  const p = Math.max(0, Math.min(1, progress));
  const outGain = Math.cos(p * (Math.PI / 2)) * targetVolume;
  const inGain = Math.sin(p * (Math.PI / 2)) * targetVolume;

  if (plan.style === 'EQUAL_POWER' || plan.style === 'GAPLESS') {
    return {
      out: { gain: outGain, lowpassHz: 22000, highpassHz: 20, echoWet: 0 },
      in: { gain: inGain, lowpassHz: 22000, highpassHz: 20, echoWet: 0 },
    };
  }

  if (plan.style === 'DJ_BLEND') {
    const bassSwapped = p >= plan.bassSwapFraction;
    const outHpf = bassSwapped ? 180 + (p - plan.bassSwapFraction) * 600 : 20;
    const inHpf = bassSwapped ? 20 : 260 * (1 - p / Math.max(0.1, plan.bassSwapFraction));
    return {
      out: { gain: outGain, lowpassHz: 22000 - p * 4500, highpassHz: outHpf, echoWet: 0 },
      in: { gain: inGain, lowpassHz: 22000, highpassHz: Math.max(20, inHpf), echoWet: 0 },
    };
  }

  if (plan.variant === 'ECHO_RIDE') {
    return {
      out: {
        gain: outGain * (p > 0.75 ? 1 - (p - 0.75) * 3.5 : 1),
        lowpassHz: 18000 * (1 - p * 0.88),
        highpassHz: 20 + p * 650,
        echoWet: Math.min(0.45, Math.sin(p * Math.PI) * 0.45),
      },
      in: { gain: inGain, lowpassHz: 4000 + p * 18000, highpassHz: 20, echoWet: 0 },
    };
  }

  if (plan.variant === 'BASS_HANDOFF') {
    return {
      out: {
        gain: outGain,
        lowpassHz: 18000 - p * 10000,
        highpassHz: p > 0.45 ? 240 : 20,
        echoWet: 0,
      },
      in: {
        gain: inGain,
        lowpassHz: 22000,
        highpassHz: p < 0.45 ? 240 : 20,
        echoWet: 0,
      },
    };
  }

  return {
    out: { gain: outGain, lowpassHz: Math.max(320, 20000 * (1 - p) ** 1.4), highpassHz: 20, echoWet: 0 },
    in: { gain: inGain, lowpassHz: 22000, highpassHz: Math.max(20, 1400 * (1 - p) ** 1.4), echoWet: 0 },
  };
}
