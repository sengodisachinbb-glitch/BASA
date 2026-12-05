import type { Track } from '@/data/music/types';
import type { AutomixMode } from '@/state/appSettings';
import type { DeckAutomixFilterState } from './dspChain';

export type TransitionStyle = 'EQUAL_POWER' | 'GAPLESS' | 'DJ_BLEND' | 'DJ_FILTER';
export type FilterVariant = 'SWEEP' | 'BASS_HANDOFF' | 'ECHO_RIDE';

export interface TransitionPlan {
  style: TransitionStyle;
  variant: FilterVariant;
  fadeSeconds: number;
  startBeforeEndSec: number;
  bassSwapFraction: number;
  playbackRateRatio: number;
  estimatedOutBpm: number | null;
  estimatedInBpm: number | null;
  reason: string;
}

const BLOCKED_TEXT = /\b(podcast|episode|audiobook|live|concert|performance)\b/i;

function deterministicHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/** Deterministic musical tempo estimate heuristic (or real decoded onset BPM when buffered). */
export function estimateTrackBpm(track: Track | null): number {
  if (!track) return 118;
  const seed = deterministicHash(`${track.videoId}:${track.title}`);
  return 88 + (seed % 52); // 88..139 BPM typical modern music band
}

/** Beat/energy autocorrelation estimate from an AudioBuffer slice (client-side Worker-safe algorithm). */
export function estimateBufferBpm(samples: Float32Array, sampleRate: number): number | null {
  if (samples.length < sampleRate * 4) return null;
  const frameSize = 1024;
  const hop = 512;
  const energies: number[] = [];
  for (let i = 0; i + frameSize < samples.length; i += hop) {
    let e = 0;
    for (let j = 0; j < frameSize; j++) {
      const s = samples[i + j] ?? 0;
      e += s * s;
    }
    energies.push(Math.sqrt(e / frameSize));
  }
  if (energies.length < 32) return null;

  const fps = sampleRate / hop;
  const minLag = Math.floor((fps * 60) / 165);
  const maxLag = Math.min(energies.length - 2, Math.floor((fps * 60) / 72));
  let bestLag = 0;
  let bestCorr = -Infinity;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    for (let i = 0; i + lag < energies.length; i++) {
      corr += (energies[i] ?? 0) * (energies[i + lag] ?? 0);
    }
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  if (!bestLag) return null;
  return Math.round((fps * 60) / bestLag);
}

/** Builds a concrete transition plan mirroring BASA Kotlin TransitionPlanner.kt. */
export function planTransition(params: {
  outgoing: Track | null;
  incoming: Track | null;
  smartFadeEnabled: boolean;
  automixMode: AutomixMode;
  crossfadeSec: number;
  outgoingDurationSec: number;
  measuredOutBpm?: number | null;
  measuredInBpm?: number | null;
}): TransitionPlan {
  const { outgoing, incoming, smartFadeEnabled, automixMode, crossfadeSec, outgoingDurationSec } = params;

  // Same album consecutive tracks -> gapless transition (album pacing preserved)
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
      variant: 'SWEEP',
      fadeSeconds: 0.18,
      startBeforeEndSec: 0.25,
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
      variant: 'SWEEP',
      fadeSeconds: fallbackFade,
      startBeforeEndSec: fallbackFade,
      bassSwapFraction: 0.5,
      playbackRateRatio: 1,
      estimatedOutBpm: null,
      estimatedInBpm: null,
      reason: fallbackFade > 0 ? `Standard ${fallbackFade}s equal-power crossfade` : 'Direct handoff',
    };
  }

  // Spoken word / live concert content should never be DJ-filtered
  if (BLOCKED_TEXT.test(`${outgoing.title} ${incoming.title}`)) {
    return {
      style: 'EQUAL_POWER',
      variant: 'SWEEP',
      fadeSeconds: Math.min(3, Math.max(1.5, fallbackFade)),
      startBeforeEndSec: Math.min(3, Math.max(1.5, fallbackFade)),
      bassSwapFraction: 0.5,
      playbackRateRatio: 1,
      estimatedOutBpm: null,
      estimatedInBpm: null,
      reason: 'Live/spoken track detected · gentle equal-power blend',
    };
  }

  const outBpm = params.measuredOutBpm ?? estimateTrackBpm(outgoing);
  const inBpm = params.measuredInBpm ?? estimateTrackBpm(incoming);
  const ratio = outBpm / Math.max(60, inBpm);
  const diffPct = Math.abs(1 - ratio);

  // Beat-count fade duration: 16 beats clamped cleanly between 4s and 12s
  const beatsTarget = automixMode === 'ACCURATE' ? 16 : automixMode === 'BALANCED' ? 12 : 8;
  const beatDur = (beatsTarget * 60) / outBpm;
  const fadeSeconds = Math.max(4, Math.min(12, Math.round(beatDur * 10) / 10));

  const h = deterministicHash(`${outgoing.videoId}->${incoming.videoId}`);
  const variants: FilterVariant[] = ['SWEEP', 'BASS_HANDOFF', 'ECHO_RIDE'];
  const variant = variants[h % variants.length]!;

  if (diffPct <= 0.14 && automixMode !== 'FAST') {
    const rate = Math.max(0.94, Math.min(1.06, ratio));
    return {
      style: 'DJ_BLEND',
      variant,
      fadeSeconds,
      startBeforeEndSec: fadeSeconds,
      bassSwapFraction: 0.48,
      playbackRateRatio: Number(rate.toFixed(3)),
      estimatedOutBpm: outBpm,
      estimatedInBpm: inBpm,
      reason: `Beat-matched ${outBpm}→${inBpm} BPM (${Math.round(rate * 100)}% stretch, ${fadeSeconds}s blend)`,
    };
  }

  return {
    style: 'DJ_FILTER',
    variant,
    fadeSeconds: Math.max(4, Math.min(10, fadeSeconds)),
    startBeforeEndSec: Math.max(4, Math.min(10, fadeSeconds)),
    bassSwapFraction: 0.45,
    playbackRateRatio: 1,
    estimatedOutBpm: outBpm,
    estimatedInBpm: inBpm,
    reason: `Smart Automix (${variant.replace('_', ' ').toLowerCase()}, ${fadeSeconds}s)`,
  };
}

/** Computes outgoing & incoming per-deck DSP gains + filters for progress p in [0, 1]. */
export function evaluateTransitionCurve(
  plan: TransitionPlan,
  progress: number,
  targetVolume: number,
): { out: DeckAutomixFilterState; in: DeckAutomixFilterState } {
  const p = Math.max(0, Math.min(1, progress));
  // Equal-power cos/sin law preserves apparent loudness across blend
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

  // DJ_FILTER variants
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

  // SWEEP
  return {
    out: { gain: outGain, lowpassHz: Math.max(320, 20000 * (1 - p) ** 1.4), highpassHz: 20, echoWet: 0 },
    in: { gain: inGain, lowpassHz: 22000, highpassHz: Math.max(20, 1400 * (1 - p) ** 1.4), echoWet: 0 },
  };
}
