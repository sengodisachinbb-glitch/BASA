import { describe, expect, it } from 'vitest';
import type { Track } from '@/data/music/types';
import {
  EQUALIZER_PRESETS,
  computeFrequencyResponse,
  manualCurve,
  matchingPreset,
  toneCurve,
} from './equalizerPresets';
import { alignTempoOctave, analyzePcmSamples, evaluateTransitionCurve, planTransition } from './automix';
import { isTrulyLossless, qualityTierLabel } from './nerdStats';
import { DEFAULT_APP_SETTINGS } from '@/state/appSettings';
import { apiUrl, partyServerOrigin } from '@/lib/runtimeUrls';
import { buildMatchTargetFromTrack, selectBestSourceCandidate } from './sourceResolver';
import { describeYoutubeIframeError, pickClosestIframeRate, YoutubeIframeDeck } from '@/playback/youtube/iframeAdapter';

const track = (id: string, title = id, albumId: string | null = null, index: number | null = null): Track => ({
  videoId: id,
  title,
  artists: [{ name: 'Artist', id: null }],
  album: albumId ? { name: 'Album', id: albumId } : null,
  durationSec: 210,
  explicit: false,
  thumbnail: null,
  index,
  plays: null,
});

describe('EqualizerPresets & EqCurve', () => {
  it('defines all 16 presets and resolves them round-trip', () => {
    expect(EQUALIZER_PRESETS).toHaveLength(16);
    for (const p of EQUALIZER_PRESETS) {
      expect(p.bands).toHaveLength(7);
      expect(matchingPreset(p.bands)).toBe(p.id);
    }
    expect(matchingPreset([11, -9, 2, 0, 1, 2, 3])).toBe('CUSTOM');
  });

  it('computes non-positive auto make-up preamp when any band is boosted', () => {
    const bassBoost = manualCurve(EQUALIZER_PRESETS.find((p) => p.id === 'BASS_BOOST')!.bands);
    expect(bassBoost.preampDb).toBeLessThan(0);
    const flat = manualCurve([0, 0, 0, 0, 0, 0, 0]);
    expect(flat.preampDb).toBeCloseTo(0, 4);
  });

  it('builds TonePad tilt & focused Q curves accurately', () => {
    const bright = toneCurve(5, 0, true);
    expect(bright.gainsDb[7]).toBeCloseTo(-6, 4);
    expect(bright.gainsDb[9]).toBeCloseTo(6, 4);
    expect(bright.qs[8]).toBeCloseTo(2.2, 4);
    const pts = computeFrequencyResponse(bright, 64);
    expect(pts).toHaveLength(64);
  });
});

describe('Automix TransitionPlanner', () => {
  it('picks gapless for consecutive album tracks', () => {
    const plan = planTransition({
      outgoing: track('a', 'Track 1', 'alb-1', 1),
      incoming: track('b', 'Track 2', 'alb-1', 2),
      smartFadeEnabled: true,
      automixMode: 'BALANCED',
      crossfadeSec: 8,
      outgoingDurationSec: 220,
    });
    expect(plan.style).toBe('GAPLESS');
  });

  it('blocks DJ filter gestures on podcast or live tracks', () => {
    const plan = planTransition({
      outgoing: track('p1', 'Weekly Tech Podcast Episode 12'),
      incoming: track('p2', 'Another Song'),
      smartFadeEnabled: true,
      automixMode: 'ACCURATE',
      crossfadeSec: 6,
      outgoingDurationSec: 240,
    });
    expect(plan.style).toBe('EQUAL_POWER');
  });

  it('preserves equal-power loudness across crossfade midpoint', () => {
    const plan = planTransition({
      outgoing: track('s1', 'Song One'),
      incoming: track('s2', 'Song Two'),
      smartFadeEnabled: true,
      automixMode: 'BALANCED',
      crossfadeSec: 8,
      outgoingDurationSec: 220,
      measuredOutBpm: 120,
      measuredInBpm: 122,
    });
    expect(plan.style).toBe('DJ_BLEND');
    const mid = evaluateTransitionCurve(plan, 0.5, 1.0);
    expect(mid.out.gain ** 2 + mid.in.gain ** 2).toBeCloseTo(1.0, 4);
  });

  it('degrades to FILTER_ONLY without beat stretching when PCM analysis is absent', () => {
    const plan = planTransition({
      outgoing: track('raw1', 'Unanalyzed A'),
      incoming: track('raw2', 'Unanalyzed B'),
      smartFadeEnabled: true,
      automixMode: 'ACCURATE',
      crossfadeSec: 6,
      outgoingDurationSec: 210,
    });
    expect(plan.tier).toBe('FILTER_ONLY');
    expect(plan.style).toBe('DJ_FILTER');
    expect(plan.playbackRateRatio).toBe(1);
    expect(plan.estimatedOutBpm).toBeNull();
  });

  it('folds octave tempi cleanly and detects real PCM beat grids with confidence >= 0.55', () => {
    expect(alignTempoOctave(60, 120)).toBe(60);
    expect(alignTempoOctave(128, 64)).toBe(128);

    const sr = 8000;
    const total = sr * 48;
    const pcm = new Float32Array(total);
    const beatSamples = sr * 0.5; // 120 BPM sharp kick pulse every 0.5s starting at 1.0s
    for (let i = sr; i < total - sr; i++) {
      const phase = (i - sr) % beatSamples;
      if (phase < 400) {
        pcm[i] = Math.sin((2 * Math.PI * 100 * phase) / sr) * Math.exp(-phase / 120);
      }
    }
    const analysis = analyzePcmSamples('beat-120', pcm, sr);
    expect(analysis.bpm).toBeGreaterThanOrEqual(116);
    expect(analysis.bpm).toBeLessThanOrEqual(124);
    expect(analysis.beatConfidence).toBeGreaterThanOrEqual(0.55);
    expect(analysis.audibleStartSec).toBeGreaterThanOrEqual(0.85);
    expect(analysis.audibleStartSec).toBeLessThanOrEqual(1.05);
  });
});

describe('NerdStats & Source Defaults Parity', () => {
  it('never labels lossy AAC, Opus, or WebM streams as lossless', () => {
    expect(isTrulyLossless({ lossless: false, codec: 'mp4a.40.2', container: 'mp4' })).toBe(false);
    expect(qualityTierLabel({ lossless: false, codec: 'mp4a.40.2', container: 'mp4', bitrateKbps: 320, bitDepth: null, sampleRateHz: 44100 })).toBe('High Quality');
    expect(qualityTierLabel({ lossless: false, codec: 'opus', container: 'audio/webm', bitrateKbps: 144, bitDepth: null, sampleRateHz: 48000 })).toBe('Standard');
    expect(qualityTierLabel({ lossless: true, codec: 'FLAC', container: 'FLAC', bitrateKbps: 920, bitDepth: 16, sampleRateHz: 44100 })).toBe('Lossless');
    expect(qualityTierLabel({ lossless: true, codec: 'FLAC', container: 'FLAC', bitrateKbps: 2800, bitDepth: 24, sampleRateHz: 96000 })).toBe('Hi-Res Lossless');
  });

  it('keeps JioSaavn opt-in disabled by default matching SourceRegistry.kt', () => {
    expect(DEFAULT_APP_SETTINGS.jiosaavnOptIn).toBe(false);
  });

  it('resolves API and party origins without hardcoded localhost in production client utilities', () => {
    expect(apiUrl('/api/health')).toBe('/api/health');
    expect(apiUrl('https://cdn.example.com/audio.flac')).toBe('https://cdn.example.com/audio.flac');
    expect(partyServerOrigin()).not.toContain('localhost:3000');
  });

  it('selects strict BitChord SourceResolver upgrades and fallback candidates without matching wrong versions', () => {
    const targetTrack: Track = {
      videoId: 'fHI8X4OXluQ',
      title: 'Blinding Lights',
      artists: [{ name: 'The Weeknd', id: null }],
      album: { name: 'After Hours', id: null },
      durationSec: 200,
      explicit: false,
      thumbnail: null,
      index: null,
      plays: null,
    };
    const target = buildMatchTargetFromTrack(targetTrack);

    const rows = [
      {
        sourceKind: 'jiosaavn',
        sourceName: 'JioSaavn',
        videoId: 'saavn:remix-1',
        title: 'Blinding Lights (Remix)',
        artists: [{ name: 'The Weeknd' }],
        album: { name: 'After Hours' },
        durationSec: 200,
        format: 'AAC / MP4',
        audioQuality: 'High Quality (320kbps AAC)',
      },
      {
        sourceKind: 'addon',
        sourceName: 'Lossless NAS',
        videoId: 'src:nas::bl-flac',
        title: 'Blinding Lights',
        artists: [{ name: 'The Weeknd' }],
        album: { name: 'After Hours' },
        durationSec: 201,
        format: 'FLAC',
        audioQuality: 'Lossless 16-bit/44.1kHz',
      },
      {
        sourceKind: 'jiosaavn',
        sourceName: 'JioSaavn',
        videoId: 'saavn:bl-aac',
        title: 'Blinding Lights',
        artists: [{ name: 'The Weeknd' }],
        album: { name: 'After Hours' },
        durationSec: 200,
        format: 'AAC / MP4',
        audioQuality: 'High Quality (320kbps AAC)',
      },
    ];

    const lossless = selectBestSourceCandidate(rows, target, { losslessOnly: true });
    expect(lossless?.videoId).toBe('src:nas::bl-flac');
    expect(lossless?.lossless).toBe(true);

    const nonLosslessFallback = selectBestSourceCandidate(
      rows.filter((r) => r.sourceKind !== 'addon'),
      target,
      { losslessOnly: false },
    );
    expect(nonLosslessFallback?.videoId).toBe('saavn:bl-aac');
    expect(nonLosslessFallback?.lossless).toBe(false);
  });

  it('provides accurate YouTube IFrame browser-IP fallback telemetry and rate clamping', () => {
    expect(pickClosestIframeRate(1.18, [0.5, 1, 1.25, 1.5, 2])).toBe(1.25);
    expect(pickClosestIframeRate(0.6, [0.5, 1, 1.5])).toBe(0.5);
    expect(describeYoutubeIframeError(150)).toContain('disabled embedded playback');
    expect(describeYoutubeIframeError(100)).toContain('removed or marked private');

    const deck = new YoutubeIframeDeck();
    expect(deck.isActive).toBe(false);
    deck.volume = 0.42;
    expect(deck.volume).toBeCloseTo(0.42, 4);
    deck.dispose();
  });
});
