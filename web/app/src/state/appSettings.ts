import { create } from 'zustand';
import { apiFetch } from '@/lib/apiClient';

export type ThemeMode = 'dark' | 'light' | 'system';
export type AudioQualityTier = 'LOW' | 'MEDIUM' | 'HIGH' | 'LOSSLESS';
export type DownloadQualityTier = 'STANDARD' | 'HIGH' | 'LOSSLESS';
export type AutomixMode = 'FAST' | 'BALANCED' | 'ACCURATE';
export type EqualizerMode = 'DYNAMIC' | 'MANUAL';
export type DetailSortMode = 'default' | 'title' | 'artist' | 'duration';

export type EqPresetId =
  | 'FLAT'
  | 'ACOUSTIC'
  | 'BASS_BOOST'
  | 'BASS_CUT'
  | 'VOCAL'
  | 'TREBLE_BOOST'
  | 'TREBLE_CUT'
  | 'LOUDNESS'
  | 'SPOKEN_WORD'
  | 'ELECTRONIC'
  | 'ROCK'
  | 'HIP_HOP'
  | 'JAZZ'
  | 'CLASSICAL'
  | 'SMALL_SPEAKERS'
  | 'LATE_NIGHT'
  | 'CUSTOM';

export type EqBands7 = [number, number, number, number, number, number, number];

export interface AppSettingsData {
  themeMode: ThemeMode;
  liquidGlass: boolean;
  reduceDynamicBlur: boolean;
  reduceAnimation: boolean;
  fullBleedArtwork: boolean;
  legacyMeshGradient: boolean;
  onboardingComplete: boolean;
  displayName: string;

  audioQualityWifi: AudioQualityTier;
  audioQualityCellular: AudioQualityTier;
  downloadQuality: DownloadQualityTier;
  wifiOnlyDownloads: boolean;
  dolbyAtmos: boolean;
  preferredOutputDeviceId: string;

  playbackSpeed: number;
  skipSilence: boolean;
  loudnessNormalization: boolean;
  spatialAudio: boolean;
  equalizerEnabled: boolean;
  equalizerPreset: EqPresetId;
  equalizerMode: EqualizerMode;
  equalizerBands: EqBands7;
  equalizerToneX: number;
  equalizerToneY: number;
  equalizerFocused: boolean;
  equalizerBalance: number;
  peakLimiterEnabled: boolean;

  smartFadeEnabled: boolean;
  automixPerformanceMode: AutomixMode;
  showNerdStats: boolean;
  preferMusicOnly: boolean;

  syncedLyrics: boolean;
  lyricsBlur: boolean;
  translationLanguage: string;
  lyricsOffsetsMs: Record<string, number>;

  animatedCanvas: boolean;
  canvasOverCellular: boolean;
  prioritizeSpotifyCanvas: boolean;
  spotifyCanvasAutoHide: boolean;

  scrobbleMinDurationSec: number;
  scrobbleDelayPercent: number;
  scrobbleDelaySeconds: number;
  scrobblePrimaryArtistOnly: boolean;

  jiosaavnOptIn: boolean;
  filterNonMusicAudio: boolean;
  audioCacheLimitMb: number;
  pinnedPlaylists: string[];
  detailSongSort: Record<string, DetailSortMode>;
}

export const DEFAULT_APP_SETTINGS: AppSettingsData = {
  themeMode: 'dark',
  liquidGlass: true,
  reduceDynamicBlur: false,
  reduceAnimation: false,
  fullBleedArtwork: true,
  legacyMeshGradient: false,
  onboardingComplete: true,
  displayName: 'BASA Listener',

  audioQualityWifi: 'LOSSLESS',
  audioQualityCellular: 'HIGH',
  downloadQuality: 'LOSSLESS',
  wifiOnlyDownloads: true,
  dolbyAtmos: true,
  preferredOutputDeviceId: '',

  playbackSpeed: 1.0,
  skipSilence: false,
  loudnessNormalization: true,
  spatialAudio: false,
  equalizerEnabled: false,
  equalizerPreset: 'FLAT',
  equalizerMode: 'DYNAMIC',
  equalizerBands: [0, 0, 0, 0, 0, 0, 0],
  equalizerToneX: 0,
  equalizerToneY: 0,
  equalizerFocused: false,
  equalizerBalance: 0,
  peakLimiterEnabled: true,

  smartFadeEnabled: false,
  automixPerformanceMode: 'BALANCED',
  showNerdStats: false,
  preferMusicOnly: true,

  syncedLyrics: true,
  lyricsBlur: true,
  translationLanguage: 'en',
  lyricsOffsetsMs: {},

  animatedCanvas: true,
  canvasOverCellular: false,
  prioritizeSpotifyCanvas: false,
  spotifyCanvasAutoHide: true,

  scrobbleMinDurationSec: 30,
  scrobbleDelayPercent: 50,
  scrobbleDelaySeconds: 180,
  scrobblePrimaryArtistOnly: false,

  jiosaavnOptIn: false,
  filterNonMusicAudio: true,
  audioCacheLimitMb: 512,
  pinnedPlaylists: [],
  detailSongSort: {},
};

const STORAGE_KEY = 'basa:settings';

function loadLocalSettings(): AppSettingsData {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<AppSettingsData>;
    return { ...DEFAULT_APP_SETTINGS, ...parsed };
  } catch {
    return DEFAULT_APP_SETTINGS;
  }
}

export function applyThemeAttributes(settings: Pick<AppSettingsData, 'themeMode' | 'reduceDynamicBlur' | 'reduceAnimation'>): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', settings.themeMode);
  root.setAttribute('data-reduce-blur', String(settings.reduceDynamicBlur));
  root.setAttribute('data-reduce-motion', String(settings.reduceAnimation));
}

interface AppSettingsStore extends AppSettingsData {
  hydrated: boolean;
  setSetting: <K extends keyof AppSettingsData>(key: K, value: AppSettingsData[K]) => void;
  patchSettings: (patch: Partial<AppSettingsData>) => void;
  hydrate: () => Promise<void>;
}

let syncTimer: ReturnType<typeof setTimeout> | null = null;
const pendingSync: Record<string, unknown> = {};

function queueServerSync(patch: Partial<AppSettingsData>) {
  Object.assign(pendingSync, patch);
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    const payload = { ...pendingSync };
    for (const k of Object.keys(pendingSync)) delete pendingSync[k];
    void apiFetch('/api/preferences', {
      method: 'PUT',
      body: JSON.stringify({ preferences: payload }),
    }).catch(() => {});
  }, 250);
}

const initial = loadLocalSettings();
applyThemeAttributes(initial);

export const useAppSettings = create<AppSettingsStore>()((set, get) => ({
  ...initial,
  hydrated: false,

  setSetting(key, value) {
    get().patchSettings({ [key]: value });
  },

  patchSettings(patch) {
    set(patch);
    const current = get();
    const serializable: Partial<AppSettingsData> = {};
    for (const key of Object.keys(DEFAULT_APP_SETTINGS) as (keyof AppSettingsData)[]) {
      (serializable as Record<string, unknown>)[key] = current[key];
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
    } catch {}
    applyThemeAttributes(current);
    queueServerSync(patch);
  },

  async hydrate() {
    try {
      const { preferences } = await apiFetch<{ preferences: Partial<AppSettingsData> }>('/api/preferences');
      if (preferences && Object.keys(preferences).length > 0) {
        const merged = { ...get(), ...preferences, hydrated: true };
        set(merged);
        applyThemeAttributes(merged);
      } else {
        set({ hydrated: true });
      }
    } catch {
      set({ hydrated: true });
    }
  },
}));
