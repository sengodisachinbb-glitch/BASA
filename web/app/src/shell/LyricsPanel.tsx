// Registers <am-lyrics>.
import '@uimaxbai/am-lyrics/am-lyrics.js';
import { Check, ChevronDown, Languages, Loader2, Minus, Settings2, Share2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useCanvas } from '@/data/spotify/canvas';
import { getBridge } from '@/extension/bridge';
import { Menu, MenuHeader, MenuItem, MenuSeparator } from '@/components/Menu';
import { apiFetch } from '@/lib/apiClient';
import { LyricClock } from '@/lyrics/clock';
import { onUngrantedChange, ungrantedOrigins } from '@/lyrics/http';
import type { SourceState } from '@/lyrics/repository';
import { enabledSources } from '@/lyrics/settings';
import { sourceById, type LyricsSourceId } from '@/lyrics/sources';
import { useLyrics, useLyricsUi } from '@/lyrics/useLyrics';
import { useAppSettings } from '@/state/appSettings';
import { getAudio, usePlayer } from '@/state/player';
import { LyricsSettings } from './LyricsSettings';

type AmLyricsElement = HTMLElement & {
  currentTime: number;
  ttml?: string;
  interpolate: boolean;
  autoScroll: boolean;
  highlightColor: string;
  fontFamily?: string;
  updateComplete?: Promise<unknown>;
};

/**
 * am-lyrics' own footer offers to fetch from its own providers; ours decide
 * (prompt §10.2). It stays in the layout, only unseen: am-lyrics measures its
 * scroll range to the footer, and `display: none` collapsed that range to zero,
 * so the lyrics never scrolled.
 */
const HIDE_FOOTER = '.lyrics-footer { visibility: hidden !important; pointer-events: none !important; }';

/** The phone's lyric typeface (@font-face in styles/global.css), then the app's. */
const LYRIC_FONT = "'BASA SF Pro Display', 'DM Sans', system-ui, sans-serif";

let lyricFont: Promise<void> | null = null;
let lyricFontLoaded = false;

/**
 * Both weights, fetched once. am-lyrics measures its lines for the scroll and
 * the wipe, so it's only built once the face is in: built earlier, it laid
 * out in the fallback and then jumped when the font arrived. A slow network
 * gives up after 1.5 s and lets the fallback show.
 */
function loadLyricFont(): Promise<void> {
  lyricFont ??= Promise.race([
    Promise.all([document.fonts.load(`700 28px ${LYRIC_FONT}`), document.fonts.load(`400 28px ${LYRIC_FONT}`)]),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ])
    .catch(() => undefined)
    .then(() => {
      lyricFontLoaded = true;
    });
  return lyricFont;
}

function useLyricFont(): boolean {
  const [ready, setReady] = useState(lyricFontLoaded);
  useEffect(() => {
    if (!ready) void loadLyricFont().then(() => setReady(true));
  }, [ready]);
  return ready;
}

/**
 * am-lyrics fades the four lines either side of the current one (0.7, 0.58,
 * 0.46) and leaves every line past them at its base 0.8, so the fifth line on
 * came back brighter. Those stay at the farthest step. Gaps keep their own
 * opacity, and the library's !important rules (scrolling by hand, unsynced
 * lyrics) still win.
 */
const FAR_LINES =
  '.lyrics-line:not(.active):not(.pre-active):not(.lyrics-activest):not(.post-active-line):not(.next-active-line)' +
  ':not(.prev-2):not(.prev-3):not(.next-2):not(.next-3):not(.lyrics-gap) { opacity: 0.46; }';

/**
 * The full-screen player's sizing (report §7): its line size, set on the host
 * by breakpoint, replaces all three of am-lyrics' container tiers, and the
 * current line sits a third of the way down. Scoped to `data-full`, so the
 * side panel keeps the library's own sizes.
 */
const FULL_SIZE =
  ':host([data-full]) .lyrics-container { --lyplus-font-size-base: var(--basa-lyric-size, 34px);' +
  ' --am-lyrics-line-height: 1.2; --am-lyrics-line-spacing: calc(var(--basa-lyric-size, 34px) * 0.7);' +
  ' --lyrics-scroll-padding-top: 30%; --am-lyrics-inline-padding: 0px; }';

/**
 * am-lyrics, exactly as it is, fed our TTML and a steered clock (prompt §10.2).
 * The clock reads the media time each frame, stamps the reading with when it
 * was taken, and is told about every seek and track change: the "lyric clock
 * dates readings by sample time" lesson. No React state per frame: the time is
 * written straight onto the element.
 */
function LyricsView({ ttml, full }: { ttml: string; full: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const element = useRef<AmLyricsElement | null>(null);
  const deck = usePlayer((s) => s.deck);
  const videoId = usePlayer((s) => s.nowPlaying?.videoId);

  // Created by hand, with its TTML set before it's attached: am-lyrics starts
  // loading the moment it connects, and through React the properties arrive
  // a beat later, so its first load went to its own providers with no title
  // and finished after ours, wiping it.
  useEffect(() => {
    const el = document.createElement('am-lyrics') as AmLyricsElement;
    el.ttml = ttml;
    el.interpolate = true;
    el.autoScroll = true;
    el.highlightColor = '#ffffff';
    el.fontFamily = LYRIC_FONT;
    el.className = 'block min-h-0 flex-1 overflow-hidden [--am-lyrics-highlight-color:#fff]';
    el.toggleAttribute('data-full', full);
    const onLineClick = (event: Event) => {
      const timestamp = (event as CustomEvent<{ timestamp: number }>).detail?.timestamp;
      if (typeof timestamp === 'number') usePlayer.getState().seek(timestamp / 1000);
    };
    el.addEventListener('line-click', onLineClick);
    host.current?.append(el);
    element.current = el;
    const unmounted = new AbortController();
    void Promise.resolve(el.updateComplete).then(() => {
      const root = el.shadowRoot;
      if (!root) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(HIDE_FOOTER + FAR_LINES + FULL_SIZE);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      // The full-screen column fades its top edge, but am-lyrics' toolbar
      // (romanize, translate, download) sits at the top of the same scroller
      // until the lines push it away. The fade grows with the scroll instead,
      // so the toolbar is never under it.
      const scroller = root.querySelector('.lyrics-container');
      const target = host.current;
      if (!full || !scroller || !target) return;
      const fade = () => target.style.setProperty('--lyrics-top-fade', `${Math.min(scroller.scrollTop, 80)}px`);
      fade();
      scroller.addEventListener('scroll', fade, { passive: true, signal: unmounted.signal });
    });
    return () => {
      unmounted.abort();
      el.removeEventListener('line-click', onLineClick);
      el.remove();
      element.current = null;
    };
    // Mounted once; a new provider's TTML is handed over below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (element.current && element.current.ttml !== ttml) element.current.ttml = ttml;
  }, [ttml]);

  useEffect(() => {
    const audio = getAudio();
    const el = element.current;
    if (!audio || !el) return;
    const clock = new LyricClock(audio.currentTime * 1000);
    let discontinuity = 0;
    let frame = 0;
    const offset = () => (videoId ? useAppSettings.getState().lyricsOffsetsMs[videoId] ?? 0 : 0);
    const tick = () => {
      const now = performance.now();
      // The reading and its stamp are taken together (offset applied cleanly in ms).
      el.currentTime = clock.frame(now, Math.trunc(audio.currentTime * 1000) + offset(), now, discontinuity);
      frame = requestAnimationFrame(tick);
    };
    const hold = () => {
      cancelAnimationFrame(frame);
      const ms = audio.currentTime * 1000 + offset();
      clock.hold(ms, performance.now());
      el.currentTime = ms;
    };
    const resume = () => {
      cancelAnimationFrame(frame);
      clock.restart();
      frame = requestAnimationFrame(tick);
    };
    const onSeeking = () => {
      discontinuity++;
      if (audio.paused) hold();
    };
    audio.addEventListener('seeking', onSeeking);
    audio.addEventListener('seeked', onSeeking);
    audio.addEventListener('pause', hold);
    audio.addEventListener('play', resume);
    if (audio.paused) hold();
    else resume();
    return () => {
      cancelAnimationFrame(frame);
      audio.removeEventListener('seeking', onSeeking);
      audio.removeEventListener('seeked', onSeeking);
      audio.removeEventListener('pause', hold);
      audio.removeEventListener('play', resume);
    };
  }, [deck, videoId, ttml]);

  // am-lyrics renders and scrolls itself; it only needs the space. Full screen fades it out at the top and bottom.
  return (
    <div
      ref={host}
      className={
        full
          ? 'flex min-h-0 flex-1 [mask-image:linear-gradient(180deg,transparent,#000_var(--lyrics-top-fade,0px),#000_50%,transparent)]'
          : 'flex min-h-0 flex-1'
      }
    />
  );
}

function useUngranted(): string[] {
  return useSyncExternalStore(onUngrantedChange, () => [...ungrantedOrigins].join(','), () => '')
    .split(',')
    .filter(Boolean);
}

const NO_STATES: Partial<Record<LyricsSourceId, SourceState>> = {};

const TRANSLATION_LANGS = [
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'Hindi' },
  { code: 'ta', label: 'Tamil' },
  { code: 'te', label: 'Telugu' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
];

function downloadLyricCardPng(title: string, artist: string, selectedLines: string[]) {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const grad = ctx.createLinearGradient(0, 0, 1080, 1350);
  grad.addColorStop(0, '#1D0C14');
  grad.addColorStop(0.5, '#0D0D0F');
  grad.addColorStop(1, '#000000');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1080, 1350);

  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.beginPath();
  ctx.roundRect(72, 110, 936, 1130, 36);
  ctx.fill();

  ctx.fillStyle = '#FA2D48';
  ctx.font = '700 30px system-ui, sans-serif';
  ctx.fillText('BASA LYRICS', 128, 195);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 44px system-ui, sans-serif';
  ctx.fillText(title.slice(0, 34), 128, 275);
  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  ctx.font = '600 30px system-ui, sans-serif';
  ctx.fillText(artist.slice(0, 44), 128, 325);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 42px system-ui, sans-serif';
  selectedLines.slice(0, 6).forEach((l, i) => {
    ctx.fillText(l.slice(0, 36), 128, 465 + i * 105);
  });

  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.font = '600 24px system-ui, sans-serif';
  ctx.fillText('Shared from BASA 2.0', 128, 1165);

  const a = document.createElement('a');
  a.download = `${title.replace(/[^\w-]+/g, '_')}-lyrics.png`;
  a.href = canvas.toDataURL('image/png');
  a.click();
}

/** The provider picker, offset adjustment, translation trigger, and lyric share card export. */
function ProviderPicker({
  current,
  full,
  onTranslate,
  onShare,
  translating,
}: {
  current: LyricsSourceId | null;
  full: boolean;
  onTranslate: () => void;
  onShare: () => void;
  translating: boolean;
}) {
  const videoId = usePlayer((s) => s.nowPlaying?.videoId ?? '');
  const states = useLyricsUi((s) => s.states[videoId]) ?? NO_STATES;
  const picked = useLyricsUi((s) => s.picked[videoId]);
  const pick = useLyricsUi((s) => s.pick);
  const offsetMs = useAppSettings((s) => (videoId ? s.lyricsOffsetsMs[videoId] ?? 0 : 0));
  const patchSettings = useAppSettings((s) => s.patchSettings);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [settings, setSettings] = useState(false);
  const [showOffset, setShowOffset] = useState(false);
  const close = useCallback(() => setAnchor(null), []);
  const label = current ? sourceById(current)?.label : 'Lyrics';

  const shiftOffset = (delta: number) => {
    if (!videoId) return;
    const prev = useAppSettings.getState().lyricsOffsetsMs;
    const nextVal = delta === 0 ? 0 : Math.max(-10000, Math.min(10000, (prev[videoId] ?? 0) + delta));
    patchSettings({ lyricsOffsetsMs: { ...prev, [videoId]: nextVal } });
  };

  return (
    <div className="flex flex-col">
      <div
        className={
          full
            ? 'flex items-center justify-between pb-1 opacity-0 transition-opacity duration-200 group-hover/panel:opacity-100 focus-within:opacity-100'
            : 'flex items-center justify-between px-4 pt-4 pb-1'
        }
      >
        <button
          className="inline-flex items-center gap-1 rounded-[8px] px-2 py-1 type-callout-emphasized text-secondary hover:bg-quinary"
          aria-haspopup="menu"
          onClick={(e) => setAnchor(e.currentTarget)}
        >
          <span>{label}</span>
          {offsetMs !== 0 && <span className="type-footnote text-key">({offsetMs > 0 ? `+${offsetMs}` : offsetMs}ms)</span>}
          <ChevronDown size={14} />
        </button>
        <div className="flex items-center gap-1">
          <button
            className="grid size-7 place-items-center rounded-[8px] text-secondary hover:bg-quinary"
            aria-label="Translate lyrics"
            title="Translate / Romanize Lyrics"
            onClick={onTranslate}
          >
            {translating ? <Loader2 size={15} className="animate-spin" /> : <Languages size={15} />}
          </button>
          <button
            className="grid size-7 place-items-center rounded-[8px] text-secondary hover:bg-quinary"
            aria-label="Share lyric card"
            title="Download Lyric Share Card PNG"
            onClick={onShare}
          >
            <Share2 size={15} />
          </button>
          <button
            className="grid size-7 place-items-center rounded-[8px] text-secondary hover:bg-quinary"
            aria-label="Lyric settings"
            onClick={() => setSettings(true)}
          >
            <Settings2 size={16} />
          </button>
        </div>
        {anchor && (
          <Menu anchor={anchor} placement="below-end" onClose={close} label="Lyrics provider">
            <MenuItem checked={!picked} onSelect={() => (close(), pick(videoId, null))}>
              Best available
            </MenuItem>
            <MenuSeparator />
            <MenuHeader>Providers</MenuHeader>
            {enabledSources().map((id) => {
              const state = states[id];
              return (
                <MenuItem
                  key={id}
                  checked={picked === id}
                  trailing={
                    state === 'pending' ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : state === 'found' ? (
                      <Check size={13} />
                    ) : state === 'missing' ? (
                      <Minus size={13} />
                    ) : undefined
                  }
                  onSelect={() => (close(), pick(videoId, id))}
                >
                  {sourceById(id)?.label}
                </MenuItem>
              );
            })}
            <MenuSeparator />
            <MenuItem onSelect={() => (close(), setShowOffset((v) => !v))}>Timing Offset ({offsetMs} ms)…</MenuItem>
            <MenuItem onSelect={() => (close(), setSettings(true))}>Lyric Settings…</MenuItem>
          </Menu>
        )}
        {settings && <LyricsSettings onClose={() => setSettings(false)} />}
      </div>
      {showOffset && videoId && (
        <div className="mx-4 mb-2 flex items-center justify-between gap-2 rounded-[10px] bg-quinary px-3 py-1.5 type-footnote">
          <span className="text-secondary">Sync Offset: {offsetMs} ms</span>
          <div className="flex gap-1.5">
            <button onClick={() => shiftOffset(-250)} className="rounded px-2 py-0.5 bg-surface text-primary">-250ms</button>
            <button onClick={() => shiftOffset(0)} className="rounded px-2 py-0.5 bg-surface text-secondary">Reset</button>
            <button onClick={() => shiftOffset(250)} className="rounded px-2 py-0.5 bg-surface text-primary">+250ms</button>
          </div>
        </div>
      )}
    </div>
  );
}

function PermissionNotice({ origins }: { origins: string[] }) {
  const names = origins.map((o) => new URL(o).host.replace(/^www\./, ''));
  return (
    <div className="mx-4 my-1.5 flex items-center gap-2.5 rounded-[10px] bg-quinary px-2.5 py-2 type-callout text-secondary">
      <span>
        {names.slice(0, 2).join(', ')}
        {names.length > 2 ? ` and ${names.length - 2} more` : ''} need the extension’s permission.
      </span>
      <button
        className="flex-none type-callout-emphasized text-key"
        // The notice stays until the extension confirms the grant (checked when this tab comes back).
        onClick={() => void getBridge()?.call('lyrics.requestPermissions', { origins })}
      >
        Allow
      </button>
    </div>
  );
}

/**
 * The track's Spotify Canvas behind the lyrics, dimmed so they stay legible.
 * Muted and looping, it fades in once it can play and pauses with the music.
 *
 * The blur runs on a quarter-size video that is then scaled up 4×: a 3px blur
 * there reads as about 12px on screen for a sixteenth of the pixels, which is
 * what keeps a blurred, playing video cheap. The 5% overscan on each side
 * keeps the soft edges out of view.
 */
function CanvasBackdrop({ url }: { url: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const playing = usePlayer((s) => s.status === 'playing' || s.status === 'buffering');
  useEffect(() => setReady(false), [url]);
  useEffect(() => {
    const el = video.current;
    if (!el || !ready) return;
    if (playing) void el.play().catch(() => undefined);
    else el.pause();
  }, [playing, ready]);
  return (
    <video
      ref={video}
      key={url}
      className="absolute top-[-5%] left-[-5%] -z-1 size-[27.5%] origin-[0_0] scale-400 object-cover opacity-0 blur-[3px] transition-opacity duration-600 [mask-image:linear-gradient(to_bottom,rgb(0_0_0/1),rgb(0_0_0/0.85))] data-ready:opacity-85"
      data-ready={ready || undefined}
      src={url}
      muted
      loop
      playsInline
      preload="auto"
      aria-hidden="true"
      onCanPlay={() => setReady(true)}
      onError={() => setReady(false)}
    />
  );
}

const panel = 'group/panel relative isolate flex min-h-0 flex-1 flex-col overflow-hidden';
// The full-screen player's column (report §7): lines 26px, then 30px from 980px, 36px from 1320px and 42px from 1680px.
const fullSizes =
  '[--basa-lyric-size:26px] min-[980px]:[--basa-lyric-size:30px] min-[1320px]:[--basa-lyric-size:36px] min-[1680px]:[--basa-lyric-size:42px]';

/**
 * The lyrics, with their provider picker and empty states: the side panel
 * (report §7), and the right-hand column of the full-screen player, where the
 * lines are larger and the player's mesh stands in for the Canvas.
 */
export function LyricsPanel({ variant = 'panel' }: { variant?: 'panel' | 'full' }) {
  const lyrics = useLyrics();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const hasTrack = nowPlaying !== null;
  const ungranted = useUngranted();
  const canvas = useCanvas();
  const lyricsBlur = useAppSettings((s) => s.lyricsBlur);
  const translationLang = useAppSettings((s) => s.translationLanguage);
  const setSetting = useAppSettings((s) => s.setSetting);
  const fontReady = useLyricFont();
  const result = lyrics.data;
  const [translatedLines, setTranslatedLines] = useState<string[] | null>(null);
  const [translateNote, setTranslateNote] = useState<string | null>(null);
  const [translating, setTranslating] = useState(false);

  useEffect(() => {
    setTranslatedLines(null);
    setTranslateNote(null);
  }, [nowPlaying?.videoId, result?.source]);

  const requestTranslation = useCallback(async (lang: string) => {
    if (!result?.lines.length) return;
    setTranslating(true);
    setTranslateNote(null);
    try {
      const texts = result.lines.map((l) => l.text).filter(Boolean).slice(0, 120);
      const res = await apiFetch<{ translations: string[]; detectedLang?: string | null }>('/api/lyrics/translate', {
        method: 'POST',
        body: JSON.stringify({ lines: texts, targetLang: lang || 'en', romanize: true }),
      });
      const norm = (c: string) => ({ iw: 'he', in: 'id' }[c.toLowerCase()] ?? c.toLowerCase().split('-')[0]);
      if (res.detectedLang && norm(res.detectedLang) === norm(lang || 'en')) {
        setTranslatedLines(null);
        setTranslateNote(`Lyrics are already in ${TRANSLATION_LANGS.find((l) => l.code === lang)?.label ?? lang}.`);
        return;
      }
      setTranslatedLines(res.translations);
    } catch {
      setTranslatedLines(null);
      setTranslateNote('Translation provider unavailable or rate-limited. Original lyrics kept.');
    } finally {
      setTranslating(false);
    }
  }, [result]);

  const handleTranslate = useCallback(async () => {
    if (translatedLines) {
      setTranslatedLines(null);
      setTranslateNote(null);
      return;
    }
    await requestTranslation(translationLang || 'en');
  }, [translatedLines, requestTranslation, translationLang]);

  const handleShare = useCallback(() => {
    if (!nowPlaying) return;
    const sample = result?.lines.map((l) => l.text).filter(Boolean).slice(0, 5) ?? ['Listening on BASA 2.0'];
    downloadLyricCardPng(nowPlaying.title, nowPlaying.artist, sample);
  }, [nowPlaying, result]);

  const full = variant === 'full';
  const empty = full
    ? 'flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center type-title-3 text-secondary'
    : 'flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-20 text-center type-[400_12px/16px] text-secondary';
  const emptyTitle = full ? 'type-title-1-emphasized text-primary' : 'type-[600_12px/16px]';

  return (
    <div className={full ? `${panel} ${fullSizes}` : panel}>
      {canvas && variant === 'panel' && lyricsBlur && <CanvasBackdrop url={canvas} />}
      <ProviderPicker
        current={result?.source ?? null}
        full={full}
        onTranslate={() => void handleTranslate()}
        onShare={handleShare}
        translating={translating}
      />
      {getBridge() && ungranted.length > 0 && !result && !lyrics.isFetching && <PermissionNotice origins={ungranted} />}
      {translateNote && (
        <div className="mx-4 mb-2 flex items-center justify-between rounded-[10px] bg-quinary px-3 py-1.5 type-footnote text-secondary">
          <span>{translateNote}</span>
          <button onClick={() => setTranslateNote(null)} className="text-key">Dismiss</button>
        </div>
      )}
      {translatedLines && result && (
        <div className="mx-4 mb-2 max-h-48 overflow-y-auto rounded-[12px] border border-separator bg-quinary p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <select
              value={translationLang}
              onChange={(e) => {
                const nextLang = e.currentTarget.value;
                setSetting('translationLanguage', nextLang);
                void requestTranslation(nextLang);
              }}
              className="rounded bg-surface px-2 py-0.5 type-footnote text-primary"
            >
              {TRANSLATION_LANGS.map((l) => (
                <option key={l.code} value={l.code}>{l.label}</option>
              ))}
            </select>
            <button onClick={() => setTranslatedLines(null)} className="type-footnote text-key">Close</button>
          </div>
          <div className="space-y-1.5">
            {result.lines.filter((l) => l.text).slice(0, translatedLines.length).map((orig, i) => (
              <button
                key={i}
                type="button"
                onClick={() => { if (orig.timeMs > 0) usePlayer.getState().seek(orig.timeMs / 1000); }}
                className="block w-full rounded px-1.5 py-0.5 text-start type-callout hover:bg-surface/60"
              >
                <div className="text-secondary">{orig.text}</div>
                <div className="font-medium text-primary">{translatedLines[i]}</div>
              </button>
            ))}
          </div>
        </div>
      )}
      {!hasTrack ? (
        <div className={empty}>
          <p className={emptyTitle}>No lyrics available</p>
          <p>Play a song to see its lyrics here.</p>
        </div>
      ) : (lyrics.isPending && lyrics.fetchStatus !== 'idle') || (result && !fontReady) ? (
        <div className={empty}>
          <Loader2 size={20} className="animate-spin" />
        </div>
      ) : result ? (
        <LyricsView ttml={result.ttml} full={full} />
      ) : (
        <div className={empty}>
          <p className={emptyTitle}>No lyrics available</p>
          <p>None of the lyric providers has this song. Try another in the list above.</p>
        </div>
      )}
    </div>
  );
}
