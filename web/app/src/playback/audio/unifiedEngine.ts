import type { DetectedExtension } from '@basa/shared/bridge';
import type { Track } from '@/data/music/types';
import { getBridge } from '@/extension/bridge';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { getLocalTrackPlayback } from '@/lib/localLibrary';
import { activeAudioQuality, getCachedMediaUrl, resolveStreamPathForTrack } from '@/lib/offlineCache';
import { apiUrl, isCrossOriginApiUrl } from '@/lib/runtimeUrls';
import { ANNA_NAGAR_FIGURES_VIDEO_ID } from '@/data/music/promoted';
import { useAppSettings } from '@/state/appSettings';
import type { LoadedTrack, VideoStream } from '@/playback/youtube/engine';
import { YouTubeEngine, SupersededError } from '@/playback/youtube/engine';
import { botguard } from '@/playback/youtube/botguard';
import { YoutubeIframeDeck } from '@/playback/youtube/iframeAdapter';
import { trackLog } from '../trackLog';
import { analyzeTrackBlob } from './automix';
import { dspEngine } from './dspChain';
import { useNerdStats } from './nerdStats';
import { resolveAlternativeSource } from './sourceResolver';

function isExtensionYouTubeReady(): boolean {
  const ext = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return Boolean(getBridge() && ext?.info.capabilities.includes('yt'));
}

function isStandardYouTubeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{11}$/.test(id);
}

interface StreamInfoJson {
  videoAvailable?: boolean;
  videoId: string;
  itag?: number;
  client?: string;
  mimeType?: string;
  fullMimeType?: string;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  channels?: number;
  loudnessDb?: number | null;
  title?: string;
  author?: string;
  thumbnails?: { url: string; width: number; height: number }[];
  aspect?: number;
  durationSec?: number | null;
  streamPath?: string;
}

/**
 * Unified deck engine:
 * - Checks IndexedDB/CacheStorage offline audio first (zero-network offline playback).
 * - Handles Local audio (`local:*`), Addons (`src:*`), JioSaavn (`saavn:*`), WebDAV (`webdav:*`).
 * - When the optional Companion Extension IS active on a YouTube videoId, uses YouTubeEngine (Shaka+SABR).
 * - Otherwise seamlessly streams YouTube audio through BASA's own CORS-clean backend proxy (`/api/ytmusic/stream/:id`).
 */
export class UnifiedAudioEngine {
  readonly audio: HTMLAudioElement;
  private ytEngine: YouTubeEngine;
  private iframeDeck: YoutubeIframeDeck;
  private loadSeq = 0;
  private currentVideoId: string | null = null;
  private objectUrlToRevoke: string | null = null;

  onFatal: ((videoId: string, message: string) => void) | null = null;
  onRecovered: ((track: LoadedTrack) => void) | null = null;

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    this.ytEngine = new YouTubeEngine(audio);
    this.ytEngine.onFatal = (videoId, message) => this.onFatal?.(videoId, message);
    this.ytEngine.onRecovered = (track) => this.onRecovered?.(track);
    this.iframeDeck = new YoutubeIframeDeck();
  }

  isUsingIframe(): boolean {
    return this.iframeDeck.isActive;
  }

  iframeControl(): YoutubeIframeDeck {
    return this.iframeDeck;
  }

  mediaControl(): HTMLAudioElement | YoutubeIframeDeck {
    return this.iframeDeck.isActive ? this.iframeDeck : this.audio;
  }

  async warm(): Promise<void> {
    if (isExtensionYouTubeReady()) {
      await this.ytEngine.warm().catch(() => {});
    }
  }

  async load(videoId: string, opts: { startSec?: number; autoplay?: boolean; track?: Track } = {}): Promise<LoadedTrack> {
    const startSec = opts.startSec ?? 0;
    const autoplay = opts.autoplay ?? true;
    const seq = ++this.loadSeq;
    await dspEngine.resume().catch(() => {});

    // 1. Offline CacheStorage hit works regardless of network / source
    const cached = await getCachedMediaUrl(videoId);
    if (seq !== this.loadSeq) {
      if (cached) URL.revokeObjectURL(cached.url);
      throw new SupersededError();
    }
    if (cached) {
      await this.stopDirect();
      await this.ytEngine.stop().catch(() => {});
      this.objectUrlToRevoke = cached.url;
      this.currentVideoId = videoId;
      const offlineLossless = /flac|alac|wav|pcm|aiff|dsd/i.test(cached.entry.mimeType);
      useNerdStats.getState().updateStats({
        activeSource: videoId.startsWith('local:') ? 'local' : videoId.startsWith('saavn:') ? 'jiosaavn' : 'youtube',
        transportMode: 'direct-local',
        client: 'OFFLINE_CACHE',
        container: cached.entry.mimeType,
        codec: cached.entry.mimeType,
        bitrateKbps: null,
        sampleRateHz: null,
        outputSampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
        bitDepth: null,
        lossless: offlineLossless,
        loudnessDb: null,
      });
      dspEngine.setTrackLoudnessDb(null);
      return this.loadDirectMediaUrl(videoId, cached.url, {
        startSec,
        autoplay,
        title: cached.entry.track.title,
        author: cached.entry.track.artists.map((a) => a.name).join(', '),
        durationSec: cached.entry.track.durationSec ?? 0,
        thumbnails: cached.entry.track.thumbnail ? [{ url: cached.entry.track.thumbnail, width: 512, height: 512 }] : [],
        formatLabel: `OFFLINE ${cached.entry.mimeType}`,
      });
    }

    // 2. Non-YouTube providers (`local:`, `src:`, `saavn:`, `webdav:`) always use direct/backend streaming
    if (!isStandardYouTubeId(videoId)) {
      await this.ytEngine.stop().catch(() => {});
      return this.loadNonYoutube(videoId, startSec, autoplay, seq);
    }

    // 3. Standard YouTube ID: check BitChord lossless Addon upgrade when LOSSLESS is requested
    const quality = activeAudioQuality();
    if (opts.track && quality === 'LOSSLESS') {
      const losslessAlt = await resolveAlternativeSource(opts.track, { quality, losslessOnly: true }).catch(() => null);
      if (seq !== this.loadSeq) throw new SupersededError();
      if (losslessAlt) {
        trackLog.i(`lossless upgrade: ${losslessAlt.sourceName} (${losslessAlt.format ?? 'lossless'})`, videoId);
        await this.ytEngine.stop().catch(() => {});
        return this.loadNonYoutube(losslessAlt.videoId, startSec, autoplay, seq, opts.track);
      }
    }

    // 4. Companion extension available: try SABR/Shaka first, fallback to backend stream on failure
    if (isExtensionYouTubeReady()) {
      try {
        await this.stopDirect();
        const loaded = await this.ytEngine.load(videoId, { startSec, autoplay });
        if (seq !== this.loadSeq) throw new SupersededError();
        this.currentVideoId = videoId;
        dspEngine.setTrackLoudnessDb(loaded.loudnessDb);
        useNerdStats.getState().updateStats({
          activeSource: 'youtube',
          transportMode: 'extension-sabr',
          client: loaded.client,
          container: loaded.format.split(' ')[1] ?? 'webm/mp4',
          codec: loaded.format,
          bitrateKbps: null,
          sampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
          bitDepth: null,
          lossless: false,
          loudnessDb: loaded.loudnessDb,
        });
        return loaded;
      } catch (err) {
        if (err instanceof SupersededError) throw err;
        trackLog.w(`Extension stream fell back to BASA Server: ${err instanceof Error ? err.message : String(err)}`, videoId);
      }
    }

    // 5. Built-in BASA Server YouTube stream with BitChord SourceResolver fallback
    await this.ytEngine.stop().catch(() => {});
    if (seq !== this.loadSeq) throw new SupersededError();
    return this.loadYoutubeViaBackend(videoId, startSec, autoplay, seq, opts.track);
  }

  private async loadNonYoutube(videoId: string, startSec: number, autoplay: boolean, seq: number, trackMeta?: Track): Promise<LoadedTrack> {
    await this.stopDirect();
    this.currentVideoId = videoId;
    const streamPath = resolveStreamPathForTrack({ videoId });

    if (videoId.startsWith('src:')) {
      // Check if addon returns a DASH manifest instead of direct audio URL
      const metaResp = await fetch(`${streamPath}&meta=1`, { credentials: 'include' }).catch(() => null);
      if (seq !== this.loadSeq) throw new SupersededError();
      const meta = metaResp && metaResp.ok ? ((await metaResp.json()) as { manifest?: string; bitrate?: number; sampleRate?: number; bitDepth?: number; codec?: string; format?: string }) : null;
      useNerdStats.getState().updateStats({
        activeSource: 'addon',
        transportMode: meta?.manifest ? 'dash' : 'backend-stream',
        client: 'ADDON',
        container: meta?.format || 'audio',
        codec: meta?.codec || meta?.format || 'addon-stream',
        bitrateKbps: meta?.bitrate ?? null,
        sampleRateHz: meta?.sampleRate ?? 48000,
        bitDepth: meta?.bitDepth ?? null,
        lossless: /flac|alac|wav|pcm|aiff|dsd/i.test(`${meta?.codec || ''} ${meta?.format || ''}`),
        loudnessDb: null,
      });
      if (meta?.manifest) {
        const shaka = (await import('shaka-player/dist/shaka-player.compiled')).default;
        const player = new shaka.Player();
        await player.attach(this.audio);
        await player.load(`data:application/dash+xml;base64,${btoa(meta.manifest)}`, startSec, 'application/dash+xml');
        if (autoplay) await this.audio.play();
        return {
          videoId,
          title: '',
          author: '',
          durationSec: Number.isFinite(this.audio.duration) ? this.audio.duration : 0,
          thumbnails: [],
          client: 'VISIONOS' as LoadedTrack['client'],
          format: `ADDON DASH ${meta.codec || ''}`.trim(),
          loudnessDb: null,
        };
      }
    } else if (videoId.startsWith('local:')) {
      const localId = videoId.slice(6);
      const localPlay = await getLocalTrackPlayback(localId);
      if (seq !== this.loadSeq) {
        if (localPlay) URL.revokeObjectURL(localPlay.url);
        throw new SupersededError();
      }
      if (!localPlay) {
        throw new Error('Local audio file not found in browser IndexedDB storage');
      }
      this.objectUrlToRevoke = localPlay.url;
      const r = localPlay.record;
      void analyzeTrackBlob(videoId, localPlay.blob);
      useNerdStats.getState().updateStats({
        activeSource: 'local',
        transportMode: 'direct-local',
        client: 'DEVICE_INDEXEDDB',
        container: r.container,
        codec: r.codec,
        bitrateKbps: r.bitrateKbps,
        sampleRateHz: r.sampleRateHz,
        outputSampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
        bitDepth: r.bitDepth,
        channels: r.channels,
        lossless: r.lossless,
        loudnessDb: null,
      });
      dspEngine.setTrackLoudnessDb(null);
      return this.loadDirectMediaUrl(videoId, localPlay.url, {
        startSec,
        autoplay,
        title: r.title,
        author: r.artist,
        durationSec: r.durationSec ?? 0,
        thumbnails: r.artworkUrl ? [{ url: r.artworkUrl, width: 512, height: 512 }] : [],
        formatLabel: `${r.lossless ? 'LOSSLESS' : 'LOCAL'} ${r.codec} ${r.bitrateKbps ? `${r.bitrateKbps}kbps` : ''}`.trim(),
      });
    } else if (videoId.startsWith('saavn:')) {
      const sep = streamPath.includes('?') ? '&' : '?';
      const metaResp = await fetch(`${streamPath}${sep}meta=1`, { credentials: 'include' }).catch(() => null);
      if (seq !== this.loadSeq) throw new SupersededError();
      const sMeta =
        metaResp && metaResp.ok
          ? ((await metaResp.json()) as { bitrate?: number; codec?: string; container?: string; sampleRate?: number })
          : null;
      const kbps = sMeta?.bitrate ?? 160;
      useNerdStats.getState().updateStats({
        activeSource: 'jiosaavn',
        transportMode: 'backend-stream',
        client: 'JIOSAAVN',
        container: sMeta?.container ?? 'mp4',
        codec: sMeta?.codec ?? 'mp4a.40.2',
        bitrateKbps: kbps,
        sampleRateHz: sMeta?.sampleRate ?? 44100,
        outputSampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
        bitDepth: null,
        lossless: false,
        loudnessDb: null,
      });
      dspEngine.setTrackLoudnessDb(null);
      return this.loadDirectMediaUrl(videoId, streamPath, {
        startSec,
        autoplay,
        title: trackMeta?.title ?? '',
        author: trackMeta?.artists.map((a) => a.name).join(', ') ?? '',
        durationSec: trackMeta?.durationSec ?? 0,
        thumbnails: trackMeta?.thumbnail ? [{ url: trackMeta.thumbnail, width: 512, height: 512 }] : [],
        formatLabel: `JioSaavn AAC ${kbps}kbps`,
      });
    } else if (videoId.startsWith('webdav:')) {
      useNerdStats.getState().updateStats({
        activeSource: 'webdav',
        transportMode: 'backend-stream',
        client: 'WEBDAV',
        container: 'WebDAV',
        codec: 'Remote Audio',
        bitrateKbps: null,
        sampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
        bitDepth: null,
        lossless: /\.?(flac|alac|wav)/i.test(streamPath),
        loudnessDb: null,
      });
    }

    dspEngine.setTrackLoudnessDb(null);
    return this.loadDirectMediaUrl(videoId, streamPath, {
      startSec,
      autoplay,
      title: trackMeta?.title ?? '',
      author: trackMeta?.artists.map((a) => a.name).join(', ') ?? '',
      durationSec: trackMeta?.durationSec ?? 0,
      thumbnails: trackMeta?.thumbnail ? [{ url: trackMeta.thumbnail, width: 512, height: 512 }] : [],
      formatLabel: videoId.startsWith('local:') ? 'Local Audio' : videoId.startsWith('saavn:') ? 'JioSaavn AAC 320kbps' : 'External Source',
    });
  }

  private async tryFallbackSource(
    videoId: string,
    startSec: number,
    autoplay: boolean,
    seq: number,
    trackMeta: Track | undefined,
    quality: ReturnType<typeof activeAudioQuality>,
    reason: string,
  ): Promise<LoadedTrack | null> {
    if (!trackMeta) return null;
    const alt = await resolveAlternativeSource(trackMeta, { quality, losslessOnly: false }).catch(() => null);
    if (seq !== this.loadSeq) throw new SupersededError();
    if (!alt) return null;
    trackLog.w(`YouTube stream fallback -> ${alt.sourceName} (${reason})`, videoId);
    return this.loadNonYoutube(alt.videoId, startSec, autoplay, seq, trackMeta);
  }

  private async tryYoutubeWithBotguard(
    videoId: string,
    quality: ReturnType<typeof activeAudioQuality>,
    seq: number,
  ): Promise<StreamInfoJson | null> {
    try {
      await Promise.race([
        botguard.init(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('BotGuard timeout')), 2500)),
      ]);
      const pot = await botguard.mint(videoId);
      if (!pot || seq !== this.loadSeq) return null;
      const resp = await fetch(
        apiUrl(`/api/ytmusic/stream-info/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}&pot=${encodeURIComponent(pot)}`),
        { credentials: 'include' },
      );
      if (!resp.ok) return null;
      const data = (await resp.json()) as StreamInfoJson;
      return {
        ...data,
        streamPath: `${data.streamPath || `/api/ytmusic/stream/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}`}&pot=${encodeURIComponent(pot)}`,
      };
    } catch {
      return null;
    }
  }

  private async tryIframeFallback(
    videoId: string,
    startSec: number,
    autoplay: boolean,
    seq: number,
    trackMeta: Track | undefined,
    priorReason: string,
  ): Promise<LoadedTrack> {
    trackLog.w(`Backend YouTube CDN unavailable (${priorReason}); engaging browser YouTube embed playback`, videoId);
    await this.stopDirect();
    dspEngine.setTrackLoudnessDb(null);
    const loaded = await this.iframeDeck.load(videoId, { startSec, autoplay, track: trackMeta });
    if (seq !== this.loadSeq) {
      this.iframeDeck.stop();
      throw new SupersededError();
    }
    useNerdStats.getState().updateStats({
      activeSource: 'youtube',
      transportMode: 'youtube-iframe',
      client: 'YOUTUBE_IFRAME',
      container: 'iframe-embed',
      codec: 'YouTube Embed (Browser IP)',
      bitrateKbps: null,
      sampleRateHz: 48000,
      outputSampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
      bitDepth: null,
      channels: 2,
      lossless: false,
      loudnessDb: null,
    });
    return loaded;
  }

  private async loadYoutubeViaBackend(
    videoId: string,
    startSec: number,
    autoplay: boolean,
    seq: number,
    trackMeta?: Track,
  ): Promise<LoadedTrack> {
    await this.stopDirect();
    this.currentVideoId = videoId;
    const quality = activeAudioQuality();

    let info: StreamInfoJson | null = null;
    let infoFailureReason: string | null = null;
    try {
      const resp = await fetch(apiUrl(`/api/ytmusic/stream-info/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}`), {
        credentials: 'include',
      });
      if (resp.ok) {
        info = (await resp.json()) as StreamInfoJson;
      } else {
        const errJson = (await resp.json().catch(() => null)) as { error?: string; message?: string } | null;
        infoFailureReason = errJson?.message || `HTTP ${resp.status}`;
      }
    } catch (err) {
      infoFailureReason = err instanceof Error ? err.message : 'Network error';
    }
    if (seq !== this.loadSeq) throw new SupersededError();

    if (!info && infoFailureReason) {
      const fallbackLoaded = await this.tryFallbackSource(videoId, startSec, autoplay, seq, trackMeta, quality, infoFailureReason);
      if (fallbackLoaded) return fallbackLoaded;

      info = await this.tryYoutubeWithBotguard(videoId, quality, seq);
      if (seq !== this.loadSeq) throw new SupersededError();

      if (!info) {
        return this.tryIframeFallback(videoId, startSec, autoplay, seq, trackMeta, infoFailureReason);
      }
    }

    const buildAttempt = (extraQuery = '') => ({
      streamUrl: apiUrl(
        `${info?.streamPath || `/api/ytmusic/stream/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}`}${extraQuery}`,
      ),
      loudness: typeof info?.loudnessDb === 'number' ? info.loudnessDb : null,
    });

    const applyTelemetry = (resolvedInfo: StreamInfoJson | null) => {
      const loudness = typeof resolvedInfo?.loudnessDb === 'number' ? resolvedInfo.loudnessDb : null;
      dspEngine.setTrackLoudnessDb(loudness);
      useNerdStats.getState().updateStats({
        activeSource: 'youtube',
        transportMode: 'backend-stream',
        client: resolvedInfo?.client || 'BASA_SERVER',
        container: resolvedInfo?.mimeType || 'audio/webm',
        codec: resolvedInfo?.fullMimeType || resolvedInfo?.mimeType || 'opus',
        bitrateKbps: resolvedInfo?.bitrateKbps ?? null,
        sampleRateHz: resolvedInfo?.sampleRate ?? 48000,
        outputSampleRateHz: dspEngine.getContext()?.sampleRate ?? 48000,
        bitDepth: null,
        channels: resolvedInfo?.channels ?? 2,
        lossless: false,
        loudnessDb: loudness,
      });
      trackLog.i(`stream: ${resolvedInfo?.client ?? 'SERVER'} ${resolvedInfo?.itag ?? ''} ${resolvedInfo?.mimeType ?? ''} ${resolvedInfo?.bitrateKbps ?? '?'}kbps`, videoId);
    };

    applyTelemetry(info);
    const primary = buildAttempt();

    try {
      return await this.loadDirectMediaUrl(videoId, primary.streamUrl, {
        startSec,
        autoplay,
        title: info?.title ?? trackMeta?.title ?? '',
        author: info?.author ?? trackMeta?.artists.map((a) => a.name).join(', ') ?? '',
        durationSec: info?.durationSec ?? trackMeta?.durationSec ?? 0,
        thumbnails: info?.thumbnails ?? [],
        formatLabel: `${info?.client ?? 'SERVER'} ${info?.itag ?? ''} ${info?.mimeType ?? ''} ${info?.bitrateKbps ?? ''}kbps`.trim(),
        loudnessDb: primary.loudness,
      });
    } catch (firstErr) {
      if (firstErr instanceof SupersededError || seq !== this.loadSeq) throw firstErr;
      const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);

      // Force backend client rotation excluding failed client once before falling back across sources
      try {
        const excludeParam = info?.client ? `&exclude=${encodeURIComponent(info.client)}` : '';
        const retryResp = await fetch(
          apiUrl(`/api/ytmusic/stream-info/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}&bust=1${excludeParam}`),
          { credentials: 'include' },
        );
        if (seq !== this.loadSeq) throw new SupersededError();
        if (retryResp.ok) {
          info = (await retryResp.json()) as StreamInfoJson;
          applyTelemetry(info);
          return await this.loadDirectMediaUrl(
            videoId,
            apiUrl(`${info.streamPath || `/api/ytmusic/stream/${encodeURIComponent(videoId)}?quality=${encodeURIComponent(quality)}`}&bust=1${excludeParam}`),
            {
              startSec,
              autoplay,
              title: info.title ?? trackMeta?.title ?? '',
              author: info.author ?? trackMeta?.artists.map((a) => a.name).join(', ') ?? '',
              durationSec: info.durationSec ?? trackMeta?.durationSec ?? 0,
              thumbnails: info.thumbnails ?? [],
              formatLabel: `${info.client ?? 'SERVER'} ${info.itag ?? ''} ${info.mimeType ?? ''} ${info.bitrateKbps ?? ''}kbps`.trim(),
              loudnessDb: typeof info.loudnessDb === 'number' ? info.loudnessDb : null,
            },
          );
        }
      } catch (retryErr) {
        if (retryErr instanceof SupersededError || seq !== this.loadSeq) throw retryErr;
      }

      const fallbackLoaded = await this.tryFallbackSource(videoId, startSec, autoplay, seq, trackMeta, quality, errMsg);
      if (fallbackLoaded) return fallbackLoaded;
      return this.tryIframeFallback(videoId, startSec, autoplay, seq, trackMeta, errMsg);
    }
  }

  private async loadDirectMediaUrl(
    videoId: string,
    url: string,
    meta: {
      startSec: number;
      autoplay: boolean;
      title: string;
      author: string;
      durationSec: number;
      thumbnails: { url: string; width: number; height: number }[];
      formatLabel: string;
      loudnessDb?: number | null;
    },
  ): Promise<LoadedTrack> {
    const audio = this.audio;
    const targetSpeed = Math.max(0.5, Math.min(2.0, useAppSettings.getState().playbackSpeed || 1));
    audio.defaultPlaybackRate = targetSpeed;
    audio.playbackRate = targetSpeed;
    audio.crossOrigin = url.startsWith('blob:') || url.startsWith('data:') ? null : isCrossOriginApiUrl(url) ? 'use-credentials' : null;
    audio.src = url;
    audio.load();

    await new Promise<void>((resolve, reject) => {
      if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) {
        resolve();
        return;
      }
      const cleanup = () => {
        audio.removeEventListener('loadedmetadata', onMeta);
        audio.removeEventListener('canplay', onMeta);
        audio.removeEventListener('error', onErr);
      };
      const onMeta = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error(`Audio stream failed to load (${audio.error?.message || `code ${audio.error?.code ?? '?'}`})`));
      };
      audio.addEventListener('loadedmetadata', onMeta, { once: true });
      audio.addEventListener('canplay', onMeta, { once: true });
      audio.addEventListener('error', onErr, { once: true });
    });

    if (meta.startSec > 0 && Number.isFinite(meta.startSec)) {
      audio.currentTime = meta.startSec;
    }
    if (meta.autoplay) {
      await audio.play().catch((err: unknown) => {
        // Autoplay policy block shouldn't look like dead stream; user gesture unpauses
        trackLog.w(`Playback waiting for gesture: ${err instanceof Error ? err.message : String(err)}`, videoId);
      });
    }

    const durationSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : meta.durationSec;

    return {
      videoId,
      title: meta.title,
      author: meta.author,
      durationSec,
      thumbnails: meta.thumbnails,
      client: 'VISIONOS' as LoadedTrack['client'],
      format: meta.formatLabel,
      loudnessDb: meta.loudnessDb ?? null,
    };
  }

  async videoStream(): Promise<VideoStream | null> {
    if (isExtensionYouTubeReady()) {
      const extStream = await this.ytEngine.videoStream().catch(() => null);
      if (extStream) return extStream;
    }
    const vid = this.currentVideoId;
    if (!vid || !isStandardYouTubeId(vid)) return null;
    try {
      const infoResp = await fetch(apiUrl(`/api/ytmusic/stream-info/${encodeURIComponent(vid)}?mode=video`), {
        credentials: 'include',
      });
      if (!infoResp.ok) return null;
      const info = (await infoResp.json()) as StreamInfoJson;
      if (info.videoAvailable === false || !info.streamPath) return null;
      return {
        videoId: vid,
        manifest: `DIRECT_URL:${info.streamPath}`,
        aspect: info.aspect || (vid === ANNA_NAGAR_FIGURES_VIDEO_ID ? 16 / 9 : 16 / 9),
      };
    } catch {
      return null;
    }
  }

  private async stopDirect(): Promise<void> {
    this.iframeDeck.stop();
    if (this.objectUrlToRevoke) {
      URL.revokeObjectURL(this.objectUrlToRevoke);
      this.objectUrlToRevoke = null;
    }
    if (this.audio.getAttribute('src')) {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
  }

  async stop(): Promise<void> {
    this.loadSeq++;
    this.currentVideoId = null;
    await this.stopDirect();
    await this.ytEngine.stop().catch(() => {});
  }
}
