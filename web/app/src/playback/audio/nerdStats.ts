import { create } from 'zustand';

export interface NerdStatsState {
  activeSource: 'youtube' | 'local' | 'addon' | 'jiosaavn' | 'webdav' | 'unknown';
  transportMode: 'backend-stream' | 'extension-sabr' | 'direct-local' | 'dash' | 'youtube-iframe' | 'idle';
  client: string;
  container: string;
  codec: string;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  outputSampleRateHz: number | null;
  bitDepth: number | null;
  channels: number;
  lossless: boolean;
  loudnessDb: number | null;
  automixStatus: string;
  outputDeviceLabel: string;
  latencyMs: number | null;
  updateStats: (patch: Partial<Omit<NerdStatsState, 'updateStats' | 'reset'>>) => void;
  reset: () => void;
}

const LOSSLESS_MIME_OR_CODEC = /flac|alac|pcm|lpcm|wav|aiff|dsd/i;

export function isTrulyLossless(stats: Pick<NerdStatsState, 'lossless' | 'codec' | 'container'>): boolean {
  if (stats.lossless) return true;
  if (/aac|mp4a|opus|vorbis|mp3|webm/i.test(`${stats.codec} ${stats.container}`)) return false;
  return LOSSLESS_MIME_OR_CODEC.test(`${stats.codec} ${stats.container}`);
}

export function qualityTierLabel(
  stats: Pick<NerdStatsState, 'lossless' | 'codec' | 'container' | 'bitrateKbps' | 'bitDepth' | 'sampleRateHz'>,
): 'Hi-Res Lossless' | 'Lossless' | 'High Quality' | 'Standard' | 'Data Saver' | 'Streaming' {
  if (isTrulyLossless(stats)) {
    if ((stats.bitDepth ?? 0) > 16 || (stats.sampleRateHz ?? 0) > 48_000) return 'Hi-Res Lossless';
    return 'Lossless';
  }
  const kbps = stats.bitrateKbps ?? 0;
  if (kbps >= 256) return 'High Quality';
  if (kbps >= 81) return 'Standard';
  if (kbps > 0 && kbps <= 80) return 'Data Saver';
  return 'Streaming';
}

const INITIAL: Omit<NerdStatsState, 'updateStats' | 'reset'> = {
  activeSource: 'unknown',
  transportMode: 'idle',
  client: '—',
  container: '—',
  codec: '—',
  bitrateKbps: null,
  sampleRateHz: null,
  outputSampleRateHz: null,
  bitDepth: null,
  channels: 2,
  lossless: false,
  loudnessDb: null,
  automixStatus: 'Idle',
  outputDeviceLabel: 'System Default Output',
  latencyMs: null,
};

export const useNerdStats = create<NerdStatsState>()((set) => ({
  ...INITIAL,
  updateStats: (patch) => set((s) => ({ ...s, ...patch })),
  reset: () => set(INITIAL),
}));
