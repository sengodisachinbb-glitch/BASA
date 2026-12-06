import type { Track } from '@/data/music/types';
import { useAppSettings } from '@/state/appSettings';
import { SupersededError, type LoadedTrack } from './engine';

interface YtPlayerInstance {
  loadVideoById(opts: { videoId: string; startSeconds?: number }): void;
  cueVideoById(opts: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  setVolume(volumePercent: number): void;
  mute(): void;
  unMute(): void;
  setPlaybackRate(suggestedRate: number): void;
  getAvailablePlaybackRates(): number[];
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getVideoData?(): { video_id?: string; title?: string; author?: string };
  destroy(): void;
}

interface YtNamespace {
  Player: new (
    el: HTMLElement | string,
    opts: {
      width?: number | string;
      height?: number | string;
      videoId?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (e: { target: YtPlayerInstance }) => void;
        onStateChange?: (e: { target: YtPlayerInstance; data: number }) => void;
        onError?: (e: { data: number }) => void;
      };
    },
  ) => YtPlayerInstance;
  PlayerState?: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YtNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

export function describeYoutubeIframeError(code: number): string {
  switch (code) {
    case 2:
      return 'Invalid YouTube track ID';
    case 5:
      return 'YouTube HTML5 player error';
    case 100:
      return 'Track was removed or marked private on YouTube';
    case 101:
    case 150:
      return 'Track owner disabled embedded playback on YouTube';
    default:
      return `YouTube player error (${code})`;
  }
}

export function pickClosestIframeRate(requested: number, available: number[]): number {
  if (!available.length) return 1;
  return available.reduce((best, cur) =>
    Math.abs(cur - requested) < Math.abs(best - requested) ? cur : best,
  );
}

let apiPromise: Promise<YtNamespace> | null = null;

export function ensureYoutubeIframeApi(): Promise<YtNamespace> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('YouTube IFrame API requires a browser environment'));
  }
  if (window.YT?.Player) return Promise.resolve(window.YT);
  apiPromise ??= new Promise<YtNamespace>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      apiPromise = null;
      reject(new Error('Timed out loading YouTube IFrame Player API'));
    }, 12_000);

    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timer);
      prevReady?.();
      if (window.YT?.Player) resolve(window.YT);
      else {
        apiPromise = null;
        reject(new Error('YouTube IFrame API initialized without YT.Player'));
      }
    };

    const existing = document.querySelector<HTMLScriptElement>('script[data-basa-yt-iframe="1"]');
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.dataset.basaYtIframe = '1';
      script.onerror = () => {
        window.clearTimeout(timer);
        apiPromise = null;
        reject(new Error('Failed to load YouTube IFrame Player API script'));
      };
      document.head.appendChild(script);
    }
  });
  return apiPromise;
}

/**
 * Browser-IP fallback player wrapping the official YouTube IFrame Player API
 * behind the HTMLAudioElement surface read by BASA's player store, scrubber,
 * LyricsPanel, Listen Together sync, and Replay recorder.
 */
export class YoutubeIframeDeck extends EventTarget {
  private host: HTMLDivElement | null = null;
  private mountEl: HTMLDivElement | null = null;
  private player: YtPlayerInstance | null = null;
  private readyPromise: Promise<YtPlayerInstance> | null = null;
  private active = false;
  private currentVideoId: string | null = null;
  private seq = 0;

  private _paused = true;
  private _ended = false;
  private _duration = 0;
  private _lastTime = 0;
  private _seekHoldUntil = 0;
  private _volume = 1;
  private _playbackRate = 1;
  private _defaultPlaybackRate = 1;
  private tickTimer: number | null = null;
  private unsubSettings: (() => void) | null = null;

  private pendingResolve: ((track: LoadedTrack) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;
  private pendingTimer: number | null = null;
  private pendingMeta: Track | undefined;
  private pendingAutoplay = true;
  private pendingLoadSeq = 0;

  constructor() {
    super();
    if (typeof window !== 'undefined') {
      this.unsubSettings = useAppSettings.subscribe((s) => {
        if (this.active) {
          this.playbackRate = s.playbackSpeed || 1;
        }
      });
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  get readyState(): number {
    return this.active ? 4 : 0;
  }

  get paused(): boolean {
    return this._paused;
  }

  get ended(): boolean {
    return this._ended;
  }

  get duration(): number {
    if (this.player && this.active) {
      const d = this.player.getDuration();
      if (Number.isFinite(d) && d > 0) this._duration = d;
    }
    return this._duration;
  }

  get currentTime(): number {
    if (this.player && this.active) {
      if (Date.now() < this._seekHoldUntil) return this._lastTime;
      const t = this.player.getCurrentTime();
      if (Number.isFinite(t) && t >= 0) this._lastTime = t;
    }
    return this._lastTime;
  }

  set currentTime(seconds: number) {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    this._lastTime = clamped;
    this._seekHoldUntil = Date.now() + 900;
    this._ended = false;
    this.dispatchEvent(new Event('seeking'));
    if (this.player && this.active) {
      this.player.seekTo(clamped, true);
    }
    this.dispatchEvent(new Event('seeked'));
    this.dispatchEvent(new Event('timeupdate'));
  }

  get volume(): number {
    return this._volume;
  }

  set volume(v: number) {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 1));
    this._volume = clamped;
    if (this.player && this.active) {
      if (clamped <= 0.001) {
        this.player.mute();
        this.player.setVolume(0);
      } else {
        this.player.unMute();
        this.player.setVolume(Math.round(clamped * 100));
      }
    }
  }

  get defaultPlaybackRate(): number {
    return this._defaultPlaybackRate;
  }

  set defaultPlaybackRate(rate: number) {
    this._defaultPlaybackRate = Math.max(0.25, Math.min(2.0, rate || 1));
  }

  get playbackRate(): number {
    return this._playbackRate;
  }

  set playbackRate(rate: number) {
    const clamped = Math.max(0.25, Math.min(2.0, rate || 1));
    if (this.player && this.active) {
      const supported = this.player.getAvailablePlaybackRates?.() ?? [0.5, 1, 1.25, 1.5, 2];
      const chosen = pickClosestIframeRate(clamped, supported);
      this._playbackRate = chosen;
      this.player.setPlaybackRate(chosen);
      this.dispatchEvent(new Event('ratechange'));
    } else {
      this._playbackRate = clamped;
    }
  }

  async play(): Promise<void> {
    if (!this.player || !this.active) return;
    this._ended = false;
    this._paused = false;
    this.player.playVideo();
    this.startTicker();
    this.dispatchEvent(new Event('play'));
  }

  pause(): void {
    if (!this.player || !this.active) return;
    this._paused = true;
    this.player.pauseVideo();
    this.stopTicker();
    this.dispatchEvent(new Event('pause'));
  }

  stop(): void {
    this.seq++;
    this.clearPending(new SupersededError());
    this.active = false;
    this.currentVideoId = null;
    this._paused = true;
    this._ended = false;
    this._lastTime = 0;
    this._duration = 0;
    this.stopTicker();
    if (this.player) {
      try {
        this.player.stopVideo();
      } catch {
        // Ignore stop errors if player isn't initialized yet
      }
    }
  }

  dispose(): void {
    this.stop();
    this.unsubSettings?.();
    this.unsubSettings = null;
    if (this.player) {
      try {
        this.player.destroy();
      } catch {}
      this.player = null;
    }
    this.readyPromise = null;
    if (this.host?.parentNode) {
      this.host.parentNode.removeChild(this.host);
    }
    this.host = null;
    this.mountEl = null;
  }

  private ensureMount(): HTMLDivElement {
    if (this.mountEl && this.host?.isConnected) return this.mountEl;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.dataset.basaYtFallback = '1';
    Object.assign(host.style, {
      position: 'fixed',
      bottom: '0',
      right: '0',
      width: '1px',
      height: '1px',
      opacity: '0.001',
      pointerEvents: 'none',
      overflow: 'hidden',
      zIndex: '-1',
    });
    const inner = document.createElement('div');
    host.appendChild(inner);
    document.body.appendChild(host);
    this.host = host;
    this.mountEl = inner;
    return inner;
  }

  private ensurePlayer(initialVideoId: string, startSec: number, autoplay: boolean): Promise<YtPlayerInstance> {
    if (this.player && this.readyPromise) return this.readyPromise;
    const mount = this.ensureMount();
    this.readyPromise = ensureYoutubeIframeApi().then(
      (YT) =>
        new Promise<YtPlayerInstance>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            this.readyPromise = null;
            reject(new Error('YouTube IFrame player timed out while initializing'));
          }, 12_000);

          this.player = new YT.Player(mount, {
            width: 1,
            height: 1,
            videoId: initialVideoId,
            playerVars: {
              autoplay: autoplay ? 1 : 0,
              controls: 0,
              disablekb: 1,
              fs: 0,
              iv_load_policy: 3,
              modestbranding: 1,
              playsinline: 1,
              rel: 0,
              enablejsapi: 1,
              origin: window.location.origin,
              start: Math.max(0, Math.floor(startSec)),
            },
            events: {
              onReady: (e) => {
                window.clearTimeout(timer);
                resolve(e.target);
              },
              onStateChange: (e) => this.handleStateChange(e.data, e.target),
              onError: (e) => this.handleError(e.data),
            },
          });
        }),
    );
    return this.readyPromise;
  }

  private clearPending(rejectWith?: Error) {
    if (this.pendingTimer !== null) {
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    const reject = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    if (reject && rejectWith) reject(rejectWith);
  }

  private startTicker() {
    this.stopTicker();
    this.tickTimer = window.setInterval(() => {
      if (!this.active || this._paused) return;
      this.dispatchEvent(new Event('timeupdate'));
    }, 250);
  }

  private stopTicker() {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private resolvePending(player: YtPlayerInstance) {
    if (!this.pendingResolve || this.pendingLoadSeq !== this.seq) return;
    const dur = player.getDuration();
    const d = Number.isFinite(dur) && dur > 0 ? dur : (this.pendingMeta?.durationSec ?? 0);
    this._duration = d;
    const vd = player.getVideoData?.();
    const vid = this.currentVideoId || vd?.video_id || '';
    const resolve = this.pendingResolve;
    const meta = this.pendingMeta;
    this.clearPending();
    resolve({
      videoId: vid,
      title: vd?.title || meta?.title || '',
      author: vd?.author || meta?.artists.map((a) => a.name).join(', ') || '',
      durationSec: d,
      thumbnails: meta?.thumbnail
        ? [{ url: meta.thumbnail, width: 512, height: 512 }]
        : vid
          ? [{ url: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, width: 480, height: 360 }]
          : [],
      client: 'WEB' as LoadedTrack['client'],
      format: 'YouTube Embed Audio',
      loudnessDb: null,
    });
  }

  private handleStateChange(state: number, player: YtPlayerInstance) {
    if (!this.active) return;

    if (state === YT_STATE.PLAYING) {
      this._paused = false;
      this._ended = false;
      this.resolvePending(player);
      this.startTicker();
      this.dispatchEvent(new Event('loadedmetadata'));
      this.dispatchEvent(new Event('durationchange'));
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('playing'));
      return;
    }

    if (state === YT_STATE.PAUSED) {
      this._paused = true;
      this.stopTicker();
      if (!this.pendingAutoplay && this.pendingResolve) {
        this.resolvePending(player);
      }
      this.dispatchEvent(new Event('pause'));
      return;
    }

    if (state === YT_STATE.BUFFERING) {
      this.dispatchEvent(new Event('waiting'));
      return;
    }

    if (state === YT_STATE.CUED && !this.pendingAutoplay && this.pendingResolve) {
      this.resolvePending(player);
      return;
    }

    if (state === YT_STATE.ENDED) {
      this._paused = true;
      this._ended = true;
      this.stopTicker();
      this.dispatchEvent(new Event('ended'));
    }
  }

  private handleError(code: number) {
    if (!this.active) return;
    const msg = describeYoutubeIframeError(code);
    if (this.pendingReject) {
      this.clearPending(new Error(msg));
    } else {
      this.dispatchEvent(new CustomEvent('error', { detail: msg }));
    }
  }

  async load(
    videoId: string,
    opts: { startSec?: number; autoplay?: boolean; track?: Track } = {},
  ): Promise<LoadedTrack> {
    const startSec = Math.max(0, opts.startSec ?? 0);
    const autoplay = opts.autoplay ?? true;
    const loadSeq = ++this.seq;
    this.clearPending(new SupersededError());

    const alreadyCreated = Boolean(this.player);
    this.active = true;
    this.currentVideoId = videoId;
    this._paused = !autoplay;
    this._ended = false;
    this._lastTime = startSec;
    this._seekHoldUntil = Date.now() + 1200;
    this._duration = opts.track?.durationSec ?? 0;

    const player = await this.ensurePlayer(videoId, startSec, autoplay);
    if (loadSeq !== this.seq) throw new SupersededError();

    this.volume = this._volume;
    const speed = useAppSettings.getState().playbackSpeed || 1;
    this.playbackRate = speed;

    return new Promise<LoadedTrack>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.pendingMeta = opts.track;
      this.pendingAutoplay = autoplay;
      this.pendingLoadSeq = loadSeq;

      this.pendingTimer = window.setTimeout(() => {
        if (this.pendingLoadSeq !== loadSeq) return;
        const st = player.getPlayerState?.();
        if (st === YT_STATE.PLAYING || st === YT_STATE.PAUSED || st === YT_STATE.CUED) {
          this.resolvePending(player);
        } else {
          this.clearPending(new Error('YouTube embed stream timed out waiting to start'));
        }
      }, 15_000);

      if (alreadyCreated) {
        if (autoplay) player.loadVideoById({ videoId, startSeconds: startSec });
        else player.cueVideoById({ videoId, startSeconds: startSec });
      } else {
        const currentState = player.getPlayerState?.();
        if (currentState === YT_STATE.PLAYING || (!autoplay && currentState === YT_STATE.CUED)) {
          this.resolvePending(player);
        }
      }
    });
  }
}
