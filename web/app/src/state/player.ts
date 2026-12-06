import type { DetectedExtension } from '@basa/shared/bridge';
import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { artworkAtPixels } from '@/lib/artwork';
import { queryClient } from '@/lib/queryClient';
import { extendStation } from '@/playback/queue/builder';
import {
  applyJump,
  asEntry,
  BACK_RESTARTS_AFTER_SEC,
  buildContextQueue,
  buildOneOffQueue,
  playedUserQueueIndices,
  sectionedOrder,
  shuffledStartingOrder,
  shuffledUpcomingOrder,
  upcomingUserQueueIndices,
  userQueueInsertionIndex,
  type QueueEntry,
  type QueueSource,
} from '@/playback/queue/timeline';
import { trackLog } from '@/playback/trackLog';
import type { LoadedTrack } from '@/playback/youtube/engine';
import { getLocalTrackBlob } from '@/lib/localLibrary';
import { dspEngine } from '@/playback/audio/dspChain';
import { analyzeTrackBlob, evaluateTransitionCurve, getCachedTrackAnalysis, planTransition, type TransitionPlan } from '@/playback/audio/automix';
import { useNerdStats } from '@/playback/audio/nerdStats';
import { installPlayerLifecycleHooks, useSleepTimer } from '@/playback/audio/playerIntegration';
import type { UnifiedAudioEngine } from '@/playback/audio/unifiedEngine';
import { useAppSettings } from '@/state/appSettings';

export interface NowPlaying {
  videoId: string;
  title: string;
  artist: string;
  /** Largest available; size it for display with sizedArtwork(). */
  artworkUrl: string | null;
  durationSec: number;
  /** "251 opus 140kbps via VISIONOS", once known; for the debug panel. */
  streamInfo: string | null;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';
export type RepeatMode = 'off' | 'all' | 'one';

/** Crossfade lengths offered, in seconds; 0 is off. */
export const CROSSFADE_CHOICES = [0, 3, 6, 9, 12] as const;

interface Settings {
  shuffle: boolean;
  repeat: RepeatMode;
  /** Keep playing similar music (YouTube Music radio) when the queue runs out. */
  autoplay: boolean;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
}

interface PlayerState extends Settings {
  /** The whole timeline: what played, what plays, what's next (playback/queue/timeline.ts). */
  queue: QueueEntry[];
  /** The playing entry in [queue]; -1 when nothing is loaded. */
  index: number;
  nowPlaying: NowPlaying | null;
  status: PlayerStatus;
  error: string | null;
  /** Bumped whenever the audio element in front changes (crossfade swaps them). */
  deck: number;

  /** Plays [tracks] as the context (an album, a playlist), from [startIndex]. */
  playTracks: (tracks: Track[], startIndex: number, source: QueueSource) => void;
  /** Plays one song on its own (search, home); AutoPlay carries on after it. */
  playTrack: (track: Track, source: QueueSource) => void;
  /** Plays a bare video id (the Debug page). */
  playVideo: (videoId: string, hint?: Partial<Omit<NowPlaying, 'videoId'>>) => Promise<void>;
  playNext: (tracks: Track[], source?: QueueSource | null) => void;
  addToQueue: (tracks: Track[], source?: QueueSource | null) => void;
  /** Tapping a row in Up Next (QueueTimeline.computeJumpOrder). */
  jumpTo: (index: number) => void;
  removeAt: (index: number) => void;
  /** Moves an upcoming row; both indices are into [queue] and after the playing one. */
  move: (from: number, to: number) => void;
  /** "Clear": the upcoming hand-queued tracks. The album or playlist and AutoPlay stay. */
  clearUpNext: () => void;
  next: () => void;
  previous: () => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setAutoplay: (on: boolean) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  setCrossfade: (seconds: number) => void;
}

// ---- Settings, kept across visits ---------------------------------------------------

const SETTINGS_KEY = 'basa:player';
const SESSION_KEY = 'basa:player-session';
const DEFAULT_SETTINGS: Settings = { shuffle: false, repeat: 'off', autoplay: true, volume: 1, muted: false, crossfadeSec: 0 };

interface SavedSession {
  queue: QueueEntry[];
  index: number;
  nowPlaying: NowPlaying | null;
  positionSec: number;
}

let restoredStartSec = 0;

function loadSession(): Pick<PlayerState, 'queue' | 'index' | 'nowPlaying' | 'status'> {
  if (typeof localStorage === 'undefined') return { queue: [], index: -1, nowPlaying: null, status: 'idle' };
  try {
    const parsed = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as SavedSession | null;
    if (!parsed || !Array.isArray(parsed.queue) || parsed.index < 0 || parsed.index >= parsed.queue.length || !parsed.nowPlaying) {
      return { queue: [], index: -1, nowPlaying: null, status: 'idle' };
    }
    restoredStartSec = Math.max(0, Number(parsed.positionSec) || 0);
    return {
      queue: parsed.queue,
      index: parsed.index,
      nowPlaying: parsed.nowPlaying,
      status: 'paused',
    };
  } catch {
    return { queue: [], index: -1, nowPlaying: null, status: 'idle' };
  }
}

function saveSession(positionSec?: number) {
  if (typeof localStorage === 'undefined') return;
  try {
    const { queue, index, nowPlaying } = usePlayer.getState();
    if (!queue.length || index < 0 || !nowPlaying) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const slimQueue = queue.slice(0, 80).map((e) => ({
      ...e,
      track: {
        ...e.track,
        thumbnail: e.track.thumbnail && e.track.thumbnail.startsWith('data:') && e.track.thumbnail.length > 8192 ? null : e.track.thumbnail,
      },
    }));
    const slimNp = {
      ...nowPlaying,
      artworkUrl: nowPlaying.artworkUrl && nowPlaying.artworkUrl.startsWith('data:') && nowPlaying.artworkUrl.length > 8192 ? null : nowPlaying.artworkUrl,
    };
    const pos = typeof positionSec === 'number' ? positionSec : (getAudio()?.currentTime ?? restoredStartSec);
    localStorage.setItem(SESSION_KEY, JSON.stringify({ queue: slimQueue, index, nowPlaying: slimNp, positionSec: Math.round(pos) }));
  } catch {
    // Ignore quota limits
  }
}

function loadSettings(): Settings {
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(state: Settings) {
  const { shuffle, repeat, autoplay, volume, muted, crossfadeSec } = state;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ shuffle, repeat, autoplay, volume, muted, crossfadeSec }));
}

// ---- Decks: two engines, so a crossfade can play the next track under this one ------------

interface Deck {
  engine: UnifiedAudioEngine;
  audio: HTMLAudioElement;
  /** The crossfade's share of the volume, 0–1. */
  gain: number;
}

let decks: Deck[] | null = null;
let decksPromise: Promise<Deck[]> | null = null;
let active = 0;

/** The active audio control surface (native `<audio>` or IFrame fallback), if playback has started. */
export function getAudio(): HTMLAudioElement | null {
  const deck = decks?.[active];
  if (!deck) return null;
  return deck.engine.mediaControl() as unknown as HTMLAudioElement;
}

function getDecks(): Promise<Deck[]> {
  decksPromise ??= (async () => {
    // Shaka, YouTube.js and googlevideo are the heavy part of the app; they
    // load on the first play, not with the page (prompt §3).
    const { UnifiedAudioEngine } = await import('@/playback/audio/unifiedEngine');
    queueMicrotask(() => {
      if (decks && decks[0] && decks[1]) {
        dspEngine.attachDecks([decks[0].audio, decks[1].audio]);
        installPlayerLifecycleHooks(usePlayer, () => decks, () => active);
      }
    });
    decks = [0, 1].map((n) => {
      const audio = new Audio();
      audio.preload = 'auto';
      // Media from another origin is silent inside an AudioContext unless it
      // is fetched with CORS (prompt §6, the Web Audio caveat).
      audio.crossOrigin = 'anonymous';
      const engine = new UnifiedAudioEngine(audio);
      const deck: Deck = { engine, audio, gain: 1 };
      engine.onFatal = (videoId, message) => {
        if (decks?.[active] !== deck) return;
        trackLog.e(`stopped: ${message}`, videoId);
        usePlayer.setState({ status: 'error', error: message });
      };
      engine.onRecovered = (track) => {
        if (decks?.[active] !== deck) return;
        // Keep YouTube Music's title and artist: without the queue's track the
        // video's own ("Doja Cat - Woman" by "dojacatVEVO") would replace them.
        const { queue, index } = usePlayer.getState();
        const entry = queue[index];
        applyTrack(track, entry?.track.videoId === track.videoId ? entry.track : undefined);
      };
      bindElement(deck, n);
      return deck;
    });
    applyVolumes();
    // For browser-driven tests: the elements aren't in the DOM.
    if (import.meta.env.DEV) Object.defineProperty(window, '__bcAudio', { get: getAudio, configurable: true });
    return decks;
  })();
  return decksPromise;
}

function applyVolumes() {
  const { volume, muted } = usePlayer.getState();
  for (const deck of decks ?? []) {
    const targetVol = muted ? 0 : Math.min(1, Math.max(0, volume * deck.gain));
    deck.audio.volume = targetVol;
    deck.engine.iframeControl().volume = targetVol;
  }
}

function extensionReady(): boolean {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return !!detected?.info.capabilities.includes('yt');
}

const artistNames = (track: Track) => track.artists.map((a) => a.name).join(', ');

function hintOf(track: Track): NowPlaying {
  return {
    videoId: track.videoId,
    title: track.title,
    artist: artistNames(track),
    artworkUrl: track.thumbnail,
    durationSec: track.durationSec ?? 0,
    streamInfo: null,
  };
}

// ---- Listen Together's two doors (playback/PartySync.kt) ----------------------------
//
// Every user action reports an intent through [partyHooks]; that is how the
// party hears about it. What the party does to this player goes through
// [partyPlayer] instead, which reports nothing, so a correction can never
// come back around as a control.

export interface PartyHooks {
  /** The user did something to playback, or the queue moved on by itself. */
  onIntent(): void;
  /** True when a resume must wait for the party's scheduled start (partySync starts it). */
  shouldDeferPlay(): boolean;
  /** A listener in a host-locked party: play/pause is theirs alone. True when handled. */
  onLockedTransport(playing: boolean): boolean;
  /** In a party, AutoPlay is the party's: one elected member tops up the shared queue. */
  inParty(): boolean;
}

let partyHooks: PartyHooks | null = null;
export function setPartyHooks(hooks: PartyHooks | null): void {
  partyHooks = hooks;
}
const intent = () => partyHooks?.onIntent();

// ---- Store ------------------------------------------------------------------------

/** Each load gets a number; an answer for an older one is dropped. */
let loadToken = 0;
/** Canonical positions of the queue before shuffle, for turning it off again. */
let canonical: Map<string, number> | null = null;

export const usePlayer = create<PlayerState>()((set, get) => ({
  ...loadSettings(),
  ...loadSession(),
  error: null,
  deck: 0,

  playTracks(tracks, startIndex, source) {
    const playable = tracks.filter((t) => t.videoId && !t.videoId.startsWith('sp:') && !t.videoId.startsWith('sp-miss:') && !t.unavailable);
    if (!playable.length) return;
    const requested = tracks[startIndex];
    const mappedIndex = requested ? Math.max(0, playable.findIndex((t) => t.videoId === requested.videoId)) : 0;
    const { queue, index, shuffle } = get();
    const built = buildContextQueue(queue, index, playable, mappedIndex, source);
    if (shuffle) {
      canonical = positions(built.timeline);
      set({ queue: shuffledStartingOrder(built.timeline, built.startIndex) });
      void startAt(0);
    } else {
      canonical = null;
      set({ queue: built.timeline });
      void startAt(built.startIndex);
    }
    intent();
  },

  playTrack(track, source) {
    if (!track.videoId || track.videoId.startsWith('sp:') || track.videoId.startsWith('sp-miss:') || track.unavailable) return;
    const { queue, index } = get();
    canonical = null;
    set({ queue: buildOneOffQueue(queue, index, track, source) });
    void startAt(0);
    intent();
  },

  async playVideo(videoId, hint = {}) {
    get().playTrack(
      {
        videoId,
        title: hint.title ?? '',
        artists: hint.artist ? [{ name: hint.artist, id: null }] : [],
        album: null,
        durationSec: hint.durationSec ?? null,
        explicit: false,
        thumbnail: hint.artworkUrl ?? null,
        index: null,
        plays: null,
      },
      { title: 'Debug', type: 'other' },
    );
  },

  playNext(tracks, source = null) {
    insertUser(tracks, source, true);
    intent();
  },

  addToQueue(tracks, source = null) {
    insertUser(tracks, source, false);
    intent();
  },

  jumpTo(target) {
    const { queue, index } = get();
    if (target === index) return;
    const jumped = applyJump(queue, index, target);
    if (!jumped) return;
    set({ queue: jumped.timeline });
    void startAt(jumped.index);
    intent();
  },

  removeAt(at) {
    const { queue, index } = get();
    if (at === index || at < 0 || at >= queue.length) return;
    set({ queue: queue.filter((_, i) => i !== at), index: at < index ? index - 1 : index });
    void refillAutoplay();
    intent();
  },

  move(from, to) {
    const { queue, index } = get();
    if (from <= index || to <= index || from >= queue.length || to >= queue.length || from === to) return;
    const next = [...queue];
    const [entry] = next.splice(from, 1);
    next.splice(to, 0, entry!);
    set({ queue: next });
    intent();
  },

  clearUpNext() {
    const { queue, index } = get();
    const drop = new Set(upcomingUserQueueIndices(queue.map((e) => e.tier), index));
    set({ queue: queue.filter((_, i) => !drop.has(i)) });
    intent();
  },

  next() {
    void advance(false).then(intent);
  },

  previous() {
    const { index, queue, repeat } = get();
    const audio = getAudio();
    if (audio && audio.currentTime > BACK_RESTARTS_AFTER_SEC) return get().seek(0);
    if (index > 0) void startAt(index - 1);
    else if (repeat === 'all' && queue.length > 1) void startAt(queue.length - 1);
    else return get().seek(0);
    intent();
  },

  togglePlay() {
    const audio = getAudio();
    const { nowPlaying, status, index } = get();
    if (!nowPlaying) return;
    const resuming = !audio || audio.paused || status === 'error';
    // A listener in a party the host has locked: the press moves this device alone.
    if (partyHooks?.onLockedTransport(resuming)) return;
    if (!audio || status === 'error') {
      // A stopped, failed, or page-refreshed track starts again from where it left off.
      void startAt(index, { startSec: audio?.currentTime || restoredStartSec || 0 });
      restoredStartSec = 0;
    } else if (audio.paused) {
      // In a party, a resume waits for the instant the server schedules for everyone.
      if (!partyHooks?.shouldDeferPlay()) void audio.play().catch((e: unknown) => trackLog.w(`play() refused: ${String(e)}`));
    } else {
      cancelCrossfade();
      audio.pause();
    }
    intent();
  },

  seek(seconds) {
    const audio = getAudio();
    if (!audio) return;
    cancelCrossfade();
    audio.currentTime = Math.max(0, Math.min(seconds, audio.duration || seconds));
    updatePositionState();
    intent();
  },

  toggleShuffle() {
    const { queue, index, shuffle } = get();
    const head = queue.slice(0, index + 1);
    const upcoming = queue.slice(index + 1);
    if (!shuffle) {
      canonical = positions(queue);
      const order = shuffledUpcomingOrder(upcoming.map((e) => e.tier));
      set({ shuffle: true, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    } else {
      // Back to the order the queue had, by section; tracks added since keep their place at the end.
      const known = canonical ?? new Map<string, number>();
      const restored = upcoming
        .map((entry, i) => ({ i, at: known.get(entry.entryId) ?? Number.MAX_SAFE_INTEGER - upcoming.length + i }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.i);
      const order = sectionedOrder(restored, upcoming.map((e) => e.tier));
      canonical = null;
      set({ shuffle: false, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    }
    saveSettings(get());
  },

  cycleRepeat() {
    const repeat: RepeatMode = { off: 'all', all: 'one', one: 'off' }[get().repeat] as RepeatMode;
    set({ repeat });
    saveSettings(get());
    if (repeat === 'off') void refillAutoplay(true);
  },

  setAutoplay(autoplay) {
    set({ autoplay });
    saveSettings(get());
    if (autoplay) void refillAutoplay(true);
    else {
      // Turning it off takes the radio out of what's to come.
      const { queue, index } = get();
      set({ queue: queue.filter((e, i) => i <= index || e.tier !== 'autoplay') });
    }
  },

  setVolume(volume) {
    set({ volume: Math.min(1, Math.max(0, volume)), muted: false });
    applyVolumes();
    saveSettings(get());
  },

  toggleMute() {
    set({ muted: !get().muted });
    applyVolumes();
    saveSettings(get());
  },

  setCrossfade(seconds) {
    const clamped = Math.max(0, Math.min(12, Math.round(seconds)));
    set({ crossfadeSec: clamped });
    saveSettings(get());
  },
}));

// For browser-driven tests, next to __bcAudio.
if (import.meta.env.DEV) Object.assign(window, { __bcPlayer: usePlayer });

function positions(queue: readonly QueueEntry[]): Map<string, number> {
  return new Map(queue.map((e, i) => [e.entryId, i]));
}

function insertUser(tracks: Track[], source: QueueSource | null, isNext: boolean) {
  const playable = tracks.filter((t) => t.videoId && !t.videoId.startsWith('sp:') && !t.videoId.startsWith('sp-miss:') && !t.unavailable);
  if (!playable.length) return;
  const { queue, index } = usePlayer.getState();
  const entries = playable.map((t) => asEntry(t, 'user', source));
  if (index < 0) {
    usePlayer.setState({ queue: entries });
    void startAt(0);
    return;
  }
  const at = userQueueInsertionIndex(queue, index, isNext);
  usePlayer.setState({ queue: [...queue.slice(0, at), ...entries, ...queue.slice(at)] });
}

// ---- Loading and moving through the queue -------------------------------------------

/** Loads queue[at] into the deck in front and plays it. `auto` marks a move the player made on its own. */
async function startAt(at: number, { startSec = 0, auto = false, autoplay = true } = {}): Promise<void> {
  const state = usePlayer.getState();
  const entry = state.queue[at];
  if (!entry) return;
  cancelCrossfade();
  const token = ++loadToken;

  await dspEngine.resume().catch(() => {});

  usePlayer.setState({ index: at, nowPlaying: hintOf(entry.track), status: 'loading', error: null });
  updateMediaSession(usePlayer.getState().nowPlaying);
  try {
    const all = await getDecks();
    const deck = all[active]!;
    all[1 - active]!.engine.stop().catch(() => {});
    deck.gain = 1;
    applyVolumes();
    const track = await deck.engine.load(entry.track.videoId, { startSec, autoplay, track: entry.track });
    if (token !== loadToken) return;
    applyTrack(track, entry.track);
    if (!autoplay) usePlayer.setState({ status: 'paused' });
    afterTrackStarted();
  } catch (error) {
    if (token !== loadToken || (error instanceof Error && error.name === 'SupersededError')) return;
    const message = error instanceof Error ? error.message : String(error);
    usePlayer.setState({ status: 'error', error: message });
    // A track the player reached on its own that can't play is skipped, as on the phone.
    if (auto && planNext(true)) {
      trackLog.w(`skipping: ${message}`, entry.track.videoId);
      setTimeout(() => {
        if (token === loadToken) void advance(true);
      }, 1500);
    }
  }
}

type NextPlan = { kind: 'repeat-one' } | { kind: 'index'; queue: QueueEntry[]; index: number };

/**
 * What comes after the playing track, without doing it. `auto` is a track
 * ending (repeat-one replays it); a Next tap moves on regardless.
 */
function planNext(auto: boolean): NextPlan | null {
  const { queue, index, repeat } = usePlayer.getState();
  if (auto && repeat === 'one') return { kind: 'repeat-one' };
  if (index + 1 < queue.length) return { kind: 'index', queue, index: index + 1 };
  if (repeat !== 'off' && queue.length) {
    // Round again: the hand-queued tracks have had their turn; the context repeats.
    const tiers = queue.map((e) => e.tier);
    const played = new Set(playedUserQueueIndices(tiers, index));
    const kept = queue.filter((e, i) => !played.has(i) && (e.tier !== 'user' || i > index));
    return kept.length ? { kind: 'index', queue: kept, index: 0 } : null;
  }
  return null;
}

async function advance(auto: boolean): Promise<void> {
  let plan = planNext(auto);
  if (!plan && usePlayer.getState().autoplay) {
    await refillAutoplay(true);
    plan = planNext(auto);
  }
  if (!plan) {
    // The end: leave the last track loaded and paused, as a music app does.
    if (auto) usePlayer.setState({ status: 'paused' });
    return;
  }
  if (plan.kind === 'repeat-one') {
    const audio = getAudio();
    if (audio) {
      audio.currentTime = 0;
      void audio.play();
    }
    return;
  }
  usePlayer.setState({ queue: plan.queue });
  await startAt(plan.index, { auto });
}

/** Once a track is under way: prune hand-queued tracks already played, and top up AutoPlay. */
function afterTrackStarted() {
  const { queue, index } = usePlayer.getState();
  const played = new Set(playedUserQueueIndices(queue.map((e) => e.tier), index));
  if (played.size) {
    usePlayer.setState({
      queue: queue.filter((_, i) => !played.has(i)),
      index: index - [...played].filter((i) => i < index).length,
    });
  }
  void refillAutoplay();
}

// ---- AutoPlay ---------------------------------------------------------------------

/**
 * How many AutoPlay tracks wait after the playing one (Autoplay.MAX_QUEUED_AUTOPLAY).
 * Topped back up on every track change, as on the phone: a suggestion that
 * starts playing is replaced by a new one at the end, rather than the whole
 * station arriving in one burst once the queue has run dry.
 */
const MAX_QUEUED_AUTOPLAY = 10;
let refilling: Promise<void> | null = null;
/** The track the last top-up was seeded from, so one track isn't asked about twice. */
let autoplaySeed: string | null = null;
/** Seeds that gave nothing new, so the same empty radio isn't asked for again. */
const exhaustedSeeds = new Set<string>();

function refillAutoplay(force = false): Promise<void> {
  const { autoplay, repeat, queue, index } = usePlayer.getState();
  if (!autoplay || repeat !== 'off' || index < 0) return Promise.resolve();
  // A party's AutoPlay goes through the server (party/partySync.ts), never straight onto this queue.
  if (partyHooks?.inParty()) return Promise.resolve();
  const needed = MAX_QUEUED_AUTOPLAY - queue.slice(index + 1).filter((e) => e.tier === 'autoplay').length;
  if (needed <= 0) return Promise.resolve();
  // Seeded from the playing track (loadAutoplayForCurrentTrack), not the queue's tail.
  const seed = queue[index]?.track;
  if (!seed || exhaustedSeeds.has(seed.videoId)) return Promise.resolve();
  if (!force && autoplaySeed === seed.videoId) return Promise.resolve();
  autoplaySeed = seed.videoId;
  refilling ??= (async () => {
    try {
      const { fetchRadio } = await import('@/data/music/api');
      const candidates = await fetchRadio(seed.videoId);
      const current = usePlayer.getState();
      const extra = extendStation(
        current.queue.map((e) => e.track),
        candidates,
        needed,
      );
      if (!extra.length) {
        exhaustedSeeds.add(seed.videoId);
        return;
      }
      const source: QueueSource = { title: `${seed.title} Radio`, type: 'radio', id: `RDAMVM${seed.videoId}` };
      // Still on the same track? One that moved on gets its own top-up.
      if (current.queue[current.index]?.track.videoId !== seed.videoId || !current.autoplay) {
        autoplaySeed = null;
        return;
      }
      usePlayer.setState({ queue: [...current.queue, ...extra.map((t) => asEntry(t, 'autoplay', source))] });
      trackLog.i(`AutoPlay added ${extra.length} tracks from ${seed.title}'s radio`, seed.videoId);
    } catch (error) {
      trackLog.w(`AutoPlay couldn't load the radio: ${String(error)}`, seed.videoId);
      autoplaySeed = null;
    } finally {
      refilling = null;
    }
  })();
  return refilling;
}

// ---- Crossfade ----------------------------------------------------------------------

/**
 * The fade is stepped by a timer, not requestAnimationFrame: Chrome stops
 * frames altogether in a background tab, or a window covered by another,
 * which is where music usually plays from. The new track then sat at volume
 * 0 under the old one's end, silent until the tab was looked at again.
 * Timers keep running there (at most a second apart), and each step works
 * the volumes out from the clock, so a late step only lands further along.
 */
const FADE_STEP_MS = 40;

let fade: { token: number; frame: number; pending: boolean } | null = null;
let prearm: { token: number; videoId: string; ready: boolean; plan: NextPlan & { kind: 'index' } } | null = null;

function resetDspDecks() {
  dspEngine.setDeckState(0, { gain: 1, lowpassHz: 22000, highpassHz: 20, echoWet: 0 });
  dspEngine.setDeckState(1, { gain: 1, lowpassHz: 22000, highpassHz: 20, echoWet: 0 });
}

function cancelCrossfade() {
  if (prearm) {
    prearm = null;
    if (decks) void decks[1 - active]!.engine.stop().catch(() => {});
  }
  if (!fade) return;
  clearTimeout(fade.frame);
  const wasPending = fade.pending;
  fade = null;
  resetDspDecks();
  if (!decks) return;
  // Whichever deck isn't in front stops; the one in front plays on at full volume.
  void decks[1 - active]!.engine.stop().catch(() => {});
  decks[active]!.gain = 1;
  applyVolumes();
  if (wasPending) loadToken++;
}

function computeNextTransitionPlan(front: Deck, plan: NextPlan & { kind: 'index' }): TransitionPlan {
  const state = usePlayer.getState();
  const settings = useAppSettings.getState();
  const currentEntry = state.queue[state.index]?.track ?? null;
  const nextEntry = plan.queue[plan.index]?.track ?? null;
  const outMedia = front.engine.mediaControl();
  const outDur = Number.isFinite(outMedia.duration) && outMedia.duration > 0
    ? outMedia.duration
    : (state.nowPlaying?.durationSec || currentEntry?.durationSec || 0);
  return planTransition({
    outgoing: currentEntry,
    incoming: nextEntry,
    smartFadeEnabled: settings.smartFadeEnabled,
    automixMode: settings.automixPerformanceMode,
    crossfadeSec: state.crossfadeSec,
    outgoingDurationSec: outDur,
  });
}

function maybePrearmNext(front: Deck) {
  if (!decks || fade || prearm) return;
  const plan = planNext(true);
  if (!plan || plan.kind !== 'index') return;
  const entry = plan.queue[plan.index]!;
  const back = decks[1 - active]!;
  const token = ++loadToken;
  const record = { token, videoId: entry.track.videoId, ready: false, plan };
  prearm = record;
  back.gain = 1;
  back.engine
    .load(entry.track.videoId, { startSec: 0, autoplay: false, track: entry.track })
    .then(() => {
      if (prearm === record && loadToken === token) {
        record.ready = true;
        trackLog.i('pre-armed next track for gapless transition', entry.track.videoId);
      }
    })
    .catch(() => {
      if (prearm === record) prearm = null;
    });
}

async function consumePrearmed(): Promise<boolean> {
  if (!decks || !prearm || !prearm.ready) return false;
  const armed = prearm;
  prearm = null;
  const from = decks[active]!;
  const to = decks[1 - active]!;
  const entry = armed.plan.queue[armed.plan.index];
  if (!entry || entry.track.videoId !== armed.videoId) {
    void to.engine.stop().catch(() => {});
    return false;
  }
  active = 1 - active;
  to.gain = 1;
  const toMedia = to.engine.mediaControl();
  const speed = Math.max(0.5, Math.min(2.0, useAppSettings.getState().playbackSpeed || 1));
  toMedia.defaultPlaybackRate = speed;
  toMedia.playbackRate = speed;
  applyVolumes();
  await toMedia.play().catch(() => {});
  void from.engine.stop().catch(() => {});
  usePlayer.setState((s) => ({ queue: armed.plan.queue, index: armed.plan.index, deck: s.deck + 1, status: 'playing' }));
  applyTrack({
    videoId: entry.track.videoId,
    title: entry.track.title,
    author: artistNames(entry.track),
    durationSec: Number.isFinite(toMedia.duration) && toMedia.duration > 0 ? toMedia.duration : (entry.track.durationSec ?? 0),
    thumbnails: entry.track.thumbnail ? [{ url: entry.track.thumbnail, width: 512, height: 512 }] : [],
    client: 'VISIONOS',
    format: usePlayer.getState().nowPlaying?.streamInfo ?? 'Gapless',
    loudnessDb: null,
  }, entry.track);
  afterTrackStarted();
  return true;
}

/** Called as the track in front plays: handles gapless pre-arming and crossfade/automix blends. */
function maybeCrossfade() {
  const state = usePlayer.getState();
  if (!decks || fade || state.status !== 'playing') return;
  if (useSleepTimer.getState().mode === 'afterTrack') return;
  const front = decks[active]!;
  const frontMedia = front.engine.mediaControl();
  const remaining = frontMedia.duration - frontMedia.currentTime;
  if (!Number.isFinite(remaining) || remaining <= 0) return;

  const plan = planNext(true);
  if (!plan || plan.kind !== 'index') return;
  const tPlan = computeNextTransitionPlan(front, plan);
  useNerdStats.getState().updateStats({ automixStatus: tPlan.reason });

  const targetFadeSec = tPlan.style === 'GAPLESS' ? 0 : tPlan.fadeSeconds;

  // Gapless / 0s crossfade: pre-arm standby deck cleanly ~10s before track end
  if (targetFadeSec < 0.8) {
    if (remaining <= 10 && remaining > 0.25 && !prearm) {
      maybePrearmNext(front);
    }
    if (prearm?.ready && remaining <= 0.12) {
      void consumePrearmed().then(() => intent());
    }
    return;
  }

  if (remaining <= 15 && useAppSettings.getState().smartFadeEnabled) {
    const nextEntry = plan.queue[plan.index]!.track;
    if (nextEntry.videoId.startsWith('local:') && !getCachedTrackAnalysis(nextEntry.videoId)) {
      void getLocalTrackBlob(nextEntry.videoId.slice(6)).then((b) => (b ? analyzeTrackBlob(nextEntry.videoId, b) : null));
    }
  }
  if (remaining > targetFadeSec || remaining < 0.75) return;

  if (prearm) {
    prearm = null;
    void decks[1 - active]!.engine.stop().catch(() => {});
  }

  const back = decks[1 - active]!;
  const entry = plan.queue[plan.index]!;
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.gain = 0;
  applyVolumes();
  trackLog.i(`${tPlan.style} transition over ${Math.round(remaining)}s (${tPlan.reason})`, entry.track.videoId);

  back.engine
    .load(entry.track.videoId, { startSec: tPlan.incomingCueSec || 0, autoplay: true, track: entry.track })
    .then((track) => {
      if (!fade || fade.token !== token || !decks) return;
      fade.pending = false;
      const from = front;
      const to = back;
      const fromIdx = active as 0 | 1;
      const toIdx = (1 - active) as 0 | 1;
      // The new track is the one playing now, as far as everything else knows.
      active = toIdx;
      usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: 'playing' }));
      applyTrack(track, entry.track);
      afterTrackStarted();

      const fromMedia = from.engine.mediaControl();
      const toMedia = to.engine.mediaControl();
      const length = Math.max(0.5, Math.min(fromMedia.duration - fromMedia.currentTime, targetFadeSec)) * 1000;
      const started = performance.now();
      const baseSpeed = Math.max(0.5, Math.min(2.0, useAppSettings.getState().playbackSpeed || 1));
      const step = () => {
        if (!fade || fade.token !== token) return;
        const t = Math.min(1, (performance.now() - started) / length);
        // Equal-power: the sum stays level through the middle.
        from.gain = Math.cos((t * Math.PI) / 2);
        to.gain = Math.sin((t * Math.PI) / 2);
        applyVolumes();

        const curves = evaluateTransitionCurve(tPlan, t, 1);
        dspEngine.setDeckState(fromIdx, {
          gain: 1,
          lowpassHz: curves.out.lowpassHz,
          highpassHz: curves.out.highpassHz,
          echoWet: curves.out.echoWet,
        });
        dspEngine.setDeckState(toIdx, {
          gain: 1,
          lowpassHz: curves.in.lowpassHz,
          highpassHz: curves.in.highpassHz,
          echoWet: curves.in.echoWet,
        });
        if (tPlan.style === 'DJ_BLEND' && tPlan.playbackRateRatio !== 1) {
          const blendRate = baseSpeed * (tPlan.playbackRateRatio + (1 - tPlan.playbackRateRatio) * t);
          toMedia.playbackRate = Math.max(0.5, Math.min(2.0, blendRate));
        }

        if (t < 1 && !fromMedia.ended) fade.frame = window.setTimeout(step, FADE_STEP_MS);
        else {
          fade = null;
          to.gain = 1;
          from.gain = 1;
          toMedia.playbackRate = baseSpeed;
          resetDspDecks();
          void from.engine.stop().catch(() => {});
          applyVolumes();
        }
      };
      step();
    })
    .catch((error: unknown) => {
      if (!fade || fade.token !== token) return;
      trackLog.w(`crossfade load failed: ${String(error)}; the next track starts when this one ends`, entry.track.videoId);
      fade = null;
      back.gain = 1;
      resetDspDecks();
      void back.engine.stop().catch(() => {});
      applyVolumes();
      // If the track in front already ended while this loaded, move on now.
      if (front.audio.ended) void advance(true);
    });
}

function applyTrack(track: LoadedTrack, from?: Track) {
  const nowPlaying: NowPlaying = {
    videoId: track.videoId,
    // YouTube Music metadata (from the queue) beats the video's own title.
    title: from?.title || track.title,
    // Auto-generated YouTube channels are named "Artist - Topic".
    artist: (from && artistNames(from)) || track.author.replace(/ - Topic$/, ''),
    artworkUrl: from?.thumbnail ?? track.thumbnails[0]?.url ?? null,
    durationSec: track.durationSec || from?.durationSec || 0,
    streamInfo: `${track.format} via ${track.client}`,
  };
  usePlayer.setState({ nowPlaying, error: null });
  saveSession();
  updateMediaSession(nowPlaying);
  followVideo();
}

/** A music video's picture follows the deck in front (playback/youtube/videoDeck.ts, loaded with the engine). */
function followVideo() {
  const deck = decks?.[active];
  if (!deck) return;
  void import('@/playback/youtube/videoDeck').then((m) => m.followVideo(deck.engine, deck.audio));
}

/** The elements' own events are the source of truth for play state; only the deck in front speaks. */
function bindSurface(
  element: Pick<HTMLAudioElement, 'addEventListener' | 'currentTime' | 'ended'>,
  deck: Deck,
  n: number,
  isIframeSurface: boolean,
) {
  const inFront = () => active === n && deck.engine.isUsingIframe() === isIframeSurface;
  const set = (status: PlayerStatus) => {
    if (!inFront()) return;
    if (usePlayer.getState().status === 'error' && status !== 'playing') return;
    usePlayer.setState({ status });
  };
  element.addEventListener('playing', () => set('playing'));
  element.addEventListener('pause', () => {
    if (!element.ended) {
      set('paused');
      if (inFront()) saveSession(element.currentTime);
    }
  });
  element.addEventListener('waiting', () => set('buffering'));
  element.addEventListener('ended', () => {
    if (!inFront()) return;
    if (useSleepTimer.getState().mode === 'afterTrack') {
      cancelCrossfade();
      useSleepTimer.getState().cancel();
      usePlayer.setState({ status: 'paused' });
      return;
    }
    if (fade?.pending) cancelCrossfade();
    if (prearm?.ready) {
      void consumePrearmed().then((ok) => {
        if (ok) intent();
        else void advance(true).then(intent);
      });
      return;
    }
    // The queue moving on by itself is the user's intent, as far as a party is concerned.
    void advance(true).then(intent);
  });
  let lastSessionSaveSec = -1;
  element.addEventListener('timeupdate', () => {
    if (!inFront()) return;
    maybeCrossfade();
    const curSec = Math.floor(element.currentTime);
    if (curSec > 0 && curSec % 5 === 0 && curSec !== lastSessionSaveSec) {
      lastSessionSaveSec = curSec;
      saveSession(element.currentTime);
    }
  });
  for (const event of ['durationchange', 'ratechange', 'seeked'] as const) {
    element.addEventListener(event, () => {
      if (inFront()) updatePositionState();
    });
  }
  element.addEventListener('play', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  element.addEventListener('pause', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });
}

function bindElement(deck: Deck, n: number) {
  bindSurface(deck.audio, deck, n, false);
  bindSurface(deck.engine.iframeControl() as unknown as HTMLAudioElement, deck, n, true);
}

// ---- Media Session (prompt §5.2 step 6) ---------------------------------------------

let handlersBound = false;

function updateMediaSession(track: NowPlaying | null) {
  if (!('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  if (!track) {
    session.metadata = null;
    return;
  }
  session.metadata = new MediaMetadata({
    title: track.title,
    artist: track.artist,
    artwork: track.artworkUrl
      ? [96, 256, 512].map((px) => ({ src: artworkAtPixels(track.artworkUrl!, px), sizes: `${px}x${px}` }))
      : [],
  });

  if (handlersBound) return;
  handlersBound = true;
  const handle = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Not every browser knows every action.
    }
  };
  const player = () => usePlayer.getState();
  // Through the store, so a party hears about them like any other press.
  handle('play', () => getAudio()?.paused && player().togglePlay());
  handle('pause', () => getAudio()?.paused === false && player().togglePlay());
  handle('seekto', (details) => {
    if (details.seekTime !== undefined) player().seek(details.seekTime);
  });
  handle('seekbackward', (details) => player().seek((getAudio()?.currentTime ?? 0) - (details.seekOffset ?? 10)));
  handle('seekforward', (details) => player().seek((getAudio()?.currentTime ?? 0) + (details.seekOffset ?? 10)));
  handle('previoustrack', () => player().previous());
  handle('nexttrack', () => player().next());
}

function updatePositionState() {
  const audio = getAudio();
  if (!audio || !('mediaSession' in navigator) || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      position: Math.min(audio.currentTime, audio.duration),
    });
  } catch {
    // Position past duration during a seek; the next event corrects it.
  }
}

// ---- The party's door (party/partySync.ts): moves the player, reports nothing ----------

const PARTY_SOURCE: QueueSource = { title: 'Listen Together', type: 'queue' };

export const partyPlayer = {
  /** Puts the party's running order on the player at [index], at [startSec]; starts it only when [play]. */
  load(tracks: Track[], tiers: ('user' | 'autoplay')[], index: number, startSec: number, play: boolean): Promise<void> {
    canonical = null;
    usePlayer.setState({ queue: tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE)) });
    return startAt(index, { startSec, autoplay: play });
  },
  play(): void {
    const audio = getAudio();
    if (audio?.paused) void audio.play().catch((e: unknown) => trackLog.w(`party play() refused: ${String(e)}`));
  },
  pause(): void {
    const audio = getAudio();
    if (audio && !audio.paused) {
      cancelCrossfade();
      audio.pause();
    }
  },
  seekTo(seconds: number): void {
    const audio = getAudio();
    if (!audio) return;
    cancelCrossfade();
    audio.currentTime = Math.max(0, seconds);
    updatePositionState();
  },
  /** Replaces everything after the playing track; the playing track is left alone. */
  setUpcoming(tracks: Track[], tiers: ('user' | 'autoplay')[]): void {
    const { queue, index } = usePlayer.getState();
    if (index < 0) return;
    usePlayer.setState({ queue: [...queue.slice(0, index + 1), ...tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE))] });
  },
};
