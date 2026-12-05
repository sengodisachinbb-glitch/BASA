import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import { useAppSettings } from '@/state/appSettings';
import { planTransition, evaluateTransitionCurve, type TransitionPlan } from './automix';
import { dspEngine } from './dspChain';
import { useNerdStats } from './nerdStats';

export type SleepTimerMode = 'off' | 'minutes' | 'afterTrack';

export interface PlayerNowPlayingLike {
  videoId: string;
  title: string;
  artist: string;
  artworkUrl: string | null;
  durationSec: number;
  streamInfo: string | null;
}

interface SleepTimerState {
  mode: SleepTimerMode;
  endsAtMs: number | null;
  remainingSec: number;
  setMinutes: (minutes: number) => void;
  setAfterCurrentTrack: () => void;
  cancel: () => void;
  tick: (onExpire: () => void) => void;
}

export const useSleepTimer = create<SleepTimerState>()((set, get) => ({
  mode: 'off',
  endsAtMs: null,
  remainingSec: 0,
  setMinutes(minutes) {
    const ms = Math.max(1, minutes) * 60_000;
    set({ mode: 'minutes', endsAtMs: Date.now() + ms, remainingSec: Math.round(ms / 1000) });
  },
  setAfterCurrentTrack() {
    set({ mode: 'afterTrack', endsAtMs: null, remainingSec: 0 });
  },
  cancel() {
    set({ mode: 'off', endsAtMs: null, remainingSec: 0 });
  },
  tick(onExpire) {
    const { mode, endsAtMs } = get();
    if (mode !== 'minutes' || !endsAtMs) return;
    const rem = Math.max(0, Math.ceil((endsAtMs - Date.now()) / 1000));
    if (rem <= 0) {
      set({ mode: 'off', endsAtMs: null, remainingSec: 0 });
      onExpire();
    } else {
      set({ remainingSec: rem });
    }
  },
}));

// ---- Replay Event Recorder & Scrobbler session tracker ----
interface ActivePlaySession {
  videoId: string;
  title: string;
  artist: string;
  album: string | null;
  artworkUrl: string | null;
  durationSec: number;
  startedAt: number;
  accumulatedMs: number;
  lastTickMs: number | null;
  reportedReplay: boolean;
  reportedScrobble: boolean;
}

let activeSession: ActivePlaySession | null = null;

function sourceKindOf(videoId: string): string {
  if (videoId.startsWith('local:')) return 'local';
  if (videoId.startsWith('saavn:')) return 'jiosaavn';
  if (videoId.startsWith('src:')) return 'addon';
  if (videoId.startsWith('webdav:')) return 'webdav';
  return 'youtube';
}

function primaryArtist(artistStr: string): string {
  return artistStr.split(/[,&•]/)[0]?.trim() || artistStr;
}

async function flushReplayAndScrobble(session: ActivePlaySession, completed = false): Promise<void> {
  if (session.accumulatedMs < 4_000 && !completed) return;
  const durationMs = Math.max(0, Math.round(session.durationSec * 1000));

  if (!session.reportedReplay) {
    session.reportedReplay = true;
    await apiFetch('/api/replay/event', {
      method: 'POST',
      body: JSON.stringify({
        videoId: session.videoId,
        title: session.title,
        artist: session.artist,
        album: session.album,
        artworkUrl: session.artworkUrl,
        durationMs,
        listenedMs: Math.round(session.accumulatedMs),
        sourceKind: sourceKindOf(session.videoId),
        completed,
        startedAt: session.startedAt,
      }),
    }).catch(() => {});
  }

  const settings = useAppSettings.getState();
  const scrobbleArtist = settings.scrobblePrimaryArtistOnly ? primaryArtist(session.artist) : session.artist;
  const thresholdMs = Math.max(
    settings.scrobbleMinDurationSec * 1000,
    Math.min(settings.scrobbleDelaySeconds * 1000, (durationMs || 240_000) * (settings.scrobbleDelayPercent / 100)),
  );

  if (!session.reportedScrobble && (completed || session.accumulatedMs >= thresholdMs)) {
    session.reportedScrobble = true;
    const payload = {
      title: session.title,
      artist: scrobbleArtist,
      album: session.album ?? '',
      durationSec: session.durationSec,
      timestampMs: session.startedAt,
      mode: 'scrobble',
    };
    void apiFetch('/api/integrations/lastfm/scrobble', { method: 'POST', body: JSON.stringify(payload) }).catch(() => {});
    void apiFetch('/api/integrations/listenbrainz/scrobble', { method: 'POST', body: JSON.stringify(payload) }).catch(() => {});
  }
}

function sendNowPlayingIntegrations(np: PlayerNowPlayingLike, albumName: string | null): void {
  const settings = useAppSettings.getState();
  const rawArtist = np.artist || 'Unknown Artist';
  const artist = settings.scrobblePrimaryArtistOnly ? primaryArtist(rawArtist) : rawArtist;

  const scrobblePayload = {
    title: np.title,
    artist,
    album: albumName ?? '',
    durationSec: np.durationSec || 0,
    mode: 'nowPlaying',
  };
  void apiFetch('/api/integrations/lastfm/scrobble', { method: 'POST', body: JSON.stringify(scrobblePayload) }).catch(() => {});
  void apiFetch('/api/integrations/listenbrainz/scrobble', { method: 'POST', body: JSON.stringify(scrobblePayload) }).catch(() => {});
  void apiFetch('/api/integrations/discord/presence', {
    method: 'POST',
    body: JSON.stringify({
      track: {
        title: np.title,
        artist: rawArtist,
        album: albumName ?? '',
        artworkUrl: np.artworkUrl ?? undefined,
        durationMs: Math.round((np.durationSec || 0) * 1000),
        positionMs: 0,
      },
    }),
  }).catch(() => {});
}

let hooksInstalled = false;
let currentPlan: TransitionPlan | null = null;
let currentPlanKey = '';

export interface PlayerStoreMinimal {
  getState: () => {
    status: string;
    index: number;
    queue: { track: Track }[];
    nowPlaying: PlayerNowPlayingLike | null;
    crossfadeSec: number;
    setCrossfade: (seconds: number) => void;
    togglePlay: () => void;
  };
  subscribe: (fn: (s: ReturnType<PlayerStoreMinimal['getState']>, prev: ReturnType<PlayerStoreMinimal['getState']>) => void) => () => void;
}

export function installPlayerLifecycleHooks(
  store: PlayerStoreMinimal,
  getDecks: () => { audio: HTMLAudioElement; gain: number }[] | null,
  getActiveIndex: () => number,
): void {
  if (hooksInstalled || typeof window === 'undefined') return;
  hooksInstalled = true;

  let lastOutputId = useAppSettings.getState().preferredOutputDeviceId;
  let lastSmartFade = useAppSettings.getState().smartFadeEnabled;
  useAppSettings.subscribe((s) => {
    if (s.preferredOutputDeviceId !== lastOutputId) {
      lastOutputId = s.preferredOutputDeviceId;
      void dspEngine.setOutputDevice(lastOutputId);
    }
    if (s.smartFadeEnabled !== lastSmartFade) {
      lastSmartFade = s.smartFadeEnabled;
      const pState = store.getState();
      if (lastSmartFade && pState.crossfadeSec === 0) {
        pState.setCrossfade(Math.round(currentPlan?.fadeSeconds || 6));
      }
    }
  });

  store.subscribe((state, prev) => {
    const vid = state.nowPlaying?.videoId ?? null;
    const prevVid = prev.nowPlaying?.videoId ?? null;

    if (vid !== prevVid) {
      if (activeSession) {
        if (activeSession.lastTickMs !== null) {
          activeSession.accumulatedMs += Math.max(0, Date.now() - activeSession.lastTickMs);
        }
        const finished = activeSession;
        activeSession = null;
        void flushReplayAndScrobble(finished, false);
      }

      if (vid && state.nowPlaying) {
        const currentEntry = state.queue[state.index]?.track ?? null;
        const albumName = currentEntry?.album?.name ?? null;
        activeSession = {
          videoId: vid,
          title: state.nowPlaying.title,
          artist: state.nowPlaying.artist || 'Unknown Artist',
          album: albumName,
          artworkUrl: state.nowPlaying.artworkUrl,
          durationSec: state.nowPlaying.durationSec || currentEntry?.durationSec || 0,
          startedAt: Date.now(),
          accumulatedMs: 0,
          lastTickMs: state.status === 'playing' ? Date.now() : null,
          reportedReplay: false,
          reportedScrobble: false,
        };
        sendNowPlayingIntegrations(state.nowPlaying, albumName);

        const nextTrack = state.queue[state.index + 1]?.track ?? null;
        const settings = useAppSettings.getState();
        const plan = planTransition({
          outgoing: currentEntry,
          incoming: nextTrack,
          smartFadeEnabled: settings.smartFadeEnabled,
          automixMode: settings.automixPerformanceMode,
          crossfadeSec: state.crossfadeSec,
          outgoingDurationSec: activeSession.durationSec,
        });
        currentPlan = plan;
        currentPlanKey = `${vid}->${nextTrack?.videoId ?? 'end'}`;
        useNerdStats.getState().updateStats({ automixStatus: plan.reason });
      }
    }

    if (activeSession && state.status !== prev.status) {
      if (state.status === 'playing') {
        activeSession.lastTickMs = Date.now();
        void dspEngine.resume();
      } else if (activeSession.lastTickMs !== null) {
        activeSession.accumulatedMs += Math.max(0, Date.now() - activeSession.lastTickMs);
        activeSession.lastTickMs = null;
      }
    }

    if (
      useSleepTimer.getState().mode === 'afterTrack' &&
      prevVid &&
      vid !== prevVid &&
      state.status === 'playing'
    ) {
      useSleepTimer.getState().cancel();
      window.setTimeout(() => {
        if (store.getState().status === 'playing') store.getState().togglePlay();
      }, 60);
    }
  });

  window.setInterval(() => {
    const state = store.getState();

    useSleepTimer.getState().tick(() => {
      if (store.getState().status === 'playing') {
        store.getState().togglePlay();
      }
    });

    if (activeSession && state.status === 'playing') {
      const now = Date.now();
      if (activeSession.lastTickMs !== null) {
        activeSession.accumulatedMs += Math.min(2000, Math.max(0, now - activeSession.lastTickMs));
      }
      activeSession.lastTickMs = now;
      const durMs = Math.round(activeSession.durationSec * 1000);
      const minPlayMs = durMs > 0 ? Math.min(Math.max(30_000, Math.round(durMs / 2)), 240_000) : 30_000;
      if (!activeSession.reportedReplay && activeSession.accumulatedMs >= minPlayMs) {
        void flushReplayAndScrobble(activeSession, true);
      }
    }

    const decks = getDecks();
    if (!decks || decks.length < 2) return;
    const frontIdx = (getActiveIndex() === 1 ? 1 : 0) as 0 | 1;
    const backIdx = (frontIdx === 1 ? 0 : 1) as 0 | 1;
    const back = decks[backIdx]!;

    const settings = useAppSettings.getState();
    const currentTrack = state.queue[state.index]?.track ?? null;
    const nextTrack = state.queue[state.index + 1]?.track ?? null;
    const desiredKey = `${state.nowPlaying?.videoId ?? ''}->${nextTrack?.videoId ?? 'end'}`;
    if (desiredKey !== currentPlanKey && currentTrack) {
      currentPlan = planTransition({
        outgoing: currentTrack,
        incoming: nextTrack,
        smartFadeEnabled: settings.smartFadeEnabled,
        automixMode: settings.automixPerformanceMode,
        crossfadeSec: state.crossfadeSec,
        outgoingDurationSec: state.nowPlaying?.durationSec || currentTrack.durationSec || 0,
      });
      currentPlanKey = desiredKey;
      useNerdStats.getState().updateStats({ automixStatus: currentPlan.reason });
    }

    if (currentPlan && !back.audio.paused && back.gain > 0.01 && back.gain < 0.99) {
      const curves = evaluateTransitionCurve(currentPlan, back.gain, 1);
      dspEngine.setDeckState(frontIdx, {
        gain: 1,
        lowpassHz: curves.out.lowpassHz,
        highpassHz: curves.out.highpassHz,
        echoWet: curves.out.echoWet,
      });
      dspEngine.setDeckState(backIdx, {
        gain: 1,
        lowpassHz: curves.in.lowpassHz,
        highpassHz: curves.in.highpassHz,
        echoWet: curves.in.echoWet,
      });
    } else {
      dspEngine.setDeckState(frontIdx, { gain: 1, lowpassHz: 22000, highpassHz: 20, echoWet: 0 });
      dspEngine.setDeckState(backIdx, { gain: 1, lowpassHz: 22000, highpassHz: 20, echoWet: 0 });
    }

    const ctx = dspEngine.getContext();
    if (ctx && state.status === 'playing') {
      const lat = Math.round(((ctx.baseLatency ?? 0.01) + (ctx.outputLatency ?? 0.01)) * 1000);
      if (Number.isFinite(lat)) {
        useNerdStats.getState().updateStats({ latencyMs: lat, sampleRateHz: ctx.sampleRate });
      }
    }
  }, 250);
}
