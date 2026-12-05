import { create } from 'zustand';

export interface NerdStatsState {
  activeSource: 'youtube' | 'local' | 'addon' | 'jiosaavn' | 'webdav' | 'unknown';
  transportMode: 'backend-stream' | 'extension-sabr' | 'direct-local' | 'dash' | 'idle';
  client: string;
  container: string;
  codec: string;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  bitDepth: number | null;
  channels: number;
  loudnessDb: number | null;
  automixStatus: string;
  outputDeviceLabel: string;
  latencyMs: number | null;
  updateStats: (patch: Partial<Omit<NerdStatsState, 'updateStats' | 'reset'>>) => void;
  reset: () => void;
}

const INITIAL: Omit<NerdStatsState, 'updateStats' | 'reset'> = {
  activeSource: 'unknown',
  transportMode: 'idle',
  client: '—',
  container: '—',
  codec: '—',
  bitrateKbps: null,
  sampleRateHz: 48000,
  bitDepth: null,
  channels: 2,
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
