import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { Download, History, Play, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Artwork } from '@/components/music/Artwork';
import { playTrack } from '@/components/music/play';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import { settingsUi } from './settingsStyles';

type Period = 'THIS_WEEK' | 'THIS_MONTH' | 'THIS_YEAR' | 'ALL_TIME';
type Tab = 'overview' | 'history' | 'backup';

interface ReplaySummary {
  period: Period;
  totalMinutes: number;
  totalPlays: number;
  uniqueTracks: number;
  uniqueArtists: number;
  uniqueAlbums: number;
  activeDays: number;
  peakHour: number;
  hourlyDistributionMs: number[];
  topTracks: { videoId: string; title: string; artist: string; album: string | null; artworkUrl: string | null; plays: number; listenedMs: number }[];
  topArtists: { name: string; plays: number; listenedMs: number; artworkUrl: string | null }[];
  topAlbums: { name: string; artist: string; artworkUrl: string | null; plays: number; listenedMs: number }[];
  topGenres: { name: string; plays: number; listenedMs: number }[];
}

interface HistoryRow {
  id: string;
  videoId: string;
  title: string;
  artist: string;
  album: string | null;
  artworkUrl: string | null;
  durationMs: number;
  listenedMs: number;
  sourceKind: string;
  completed: boolean;
  startedAt: number;
}

const PERIODS: { id: Period; label: string }[] = [
  { id: 'THIS_WEEK', label: 'This Week' },
  { id: 'THIS_MONTH', label: 'This Month' },
  { id: 'THIS_YEAR', label: 'This Year' },
  { id: 'ALL_TIME', label: 'All Time' },
];

function formatHour(h: number): string {
  const hr = ((h % 24) + 24) % 24;
  if (hr === 0) return '12 AM';
  if (hr < 12) return `${hr} AM`;
  if (hr === 12) return '12 PM';
  return `${hr - 12} PM`;
}

function drawReplayPosterCanvas(canvas: HTMLCanvasElement, summary: ReplaySummary) {
  const W = 1080;
  const H = 1920;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  // Deep obsidian vertical gradient matching BASA Theme.kt
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#0D0D0F');
  bg.addColorStop(0.35, '#1D0C14');
  bg.addColorStop(0.75, '#0D0D0F');
  bg.addColorStop(1, '#000000');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle ambient glow circles
  const glow = ctx.createRadialGradient(W * 0.8, 280, 20, W * 0.8, 280, 540);
  glow.addColorStop(0, 'rgba(250, 45, 72, 0.28)');
  glow.addColorStop(1, 'rgba(250, 45, 72, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#FA2D48';
  ctx.font = '700 42px system-ui, -apple-system, sans-serif';
  ctx.fillText('BASA REPLAY', 88, 140);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 84px system-ui, -apple-system, sans-serif';
  const periodTitle = PERIODS.find((p) => p.id === summary.period)?.label ?? summary.period;
  ctx.fillText(periodTitle, 88, 240);

  // Hero stat pills
  const stats = [
    { label: 'MINUTES LISTENED', val: summary.totalMinutes.toLocaleString() },
    { label: 'PLAYS COUNTED', val: summary.totalPlays.toLocaleString() },
    { label: 'UNIQUE ARTISTS', val: summary.uniqueArtists.toLocaleString() },
    { label: 'PEAK HOUR', val: formatHour(summary.peakHour) },
  ];
  stats.forEach((st, idx) => {
    const x = 88 + (idx % 2) * 465;
    const y = 330 + Math.floor(idx / 2) * 210;
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.roundRect(x, y, 440, 180, 28);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.font = '600 24px system-ui, -apple-system, sans-serif';
    ctx.fillText(st.label, x + 36, y + 64);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '800 62px system-ui, -apple-system, sans-serif';
    ctx.fillText(st.val, x + 36, y + 140);
  });

  // Top Artists
  ctx.fillStyle = '#FA2D48';
  ctx.font = '700 32px system-ui, -apple-system, sans-serif';
  ctx.fillText('TOP ARTISTS', 88, 830);
  summary.topArtists.slice(0, 5).forEach((artist, i) => {
    const y = 900 + i * 74;
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '700 34px system-ui, -apple-system, sans-serif';
    ctx.fillText(String(i + 1).padStart(2, '0'), 88, y);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 36px system-ui, -apple-system, sans-serif';
    ctx.fillText(artist.name.slice(0, 32), 160, y);
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = '500 28px system-ui, -apple-system, sans-serif';
    ctx.fillText(`${Math.max(1, Math.round(artist.listenedMs / 60000))} min`, 830, y);
  });

  // Top Songs
  ctx.fillStyle = '#FA2D48';
  ctx.font = '700 32px system-ui, -apple-system, sans-serif';
  ctx.fillText('TOP TRACKS', 88, 1340);
  summary.topTracks.slice(0, 5).forEach((tr, i) => {
    const y = 1410 + i * 74;
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '700 34px system-ui, -apple-system, sans-serif';
    ctx.fillText(String(i + 1).padStart(2, '0'), 88, y);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '600 32px system-ui, -apple-system, sans-serif';
    ctx.fillText(`${tr.title.slice(0, 34)}`, 160, y);
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = '500 26px system-ui, -apple-system, sans-serif';
    ctx.fillText(`${tr.plays} plays`, 845, y);
  });

  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = '600 26px system-ui, -apple-system, sans-serif';
  ctx.fillText('Generated locally by BASA 2.0 Web', 88, 1840);
}

export default function ReplayPage() {
  const { pathname } = useLocation();
  const [tab, setTab] = useState<Tab>(pathname === '/history' ? 'history' : 'overview');
  const [period, setPeriod] = useState<Period>('THIS_MONTH');
  const [summary, setSummary] = useState<ReplaySummary | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [historyFilter, setHistoryFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [storyOpen, setStoryOpen] = useState(false);
  const [storyIdx, setStoryIdx] = useState(0);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (pathname === '/history') setTab('history');
  }, [pathname]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, hist] = await Promise.all([
        apiFetch<ReplaySummary>(`/api/replay/summary?period=${period}`),
        apiFetch<{ items: HistoryRow[] }>('/api/replay/history?limit=150'),
      ]);
      setSummary(sum);
      setHistory(hist.items);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filteredHistory = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.title.toLowerCase().includes(q) || h.artist.toLowerCase().includes(q));
  }, [history, historyFilter]);

  const maxHourMs = useMemo(() => Math.max(1, ...(summary?.hourlyDistributionMs ?? [1])), [summary]);

  function downloadPoster() {
    if (!summary) return;
    const canvas = document.createElement('canvas');
    drawReplayPosterCanvas(canvas, summary);
    const link = document.createElement('a');
    link.download = `basa-replay-${period.toLowerCase()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  }

  async function downloadBackup() {
    const data = await apiFetch<Record<string, unknown>>('/api/replay/backup');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `basa-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusMsg('Backup exported.');
  }

  async function handleImportBackup(file: File) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await apiFetch<{ importedPlaylists: number; importedLikes: number; importedHistory: number }>('/api/replay/backup/import', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      setStatusMsg(`Imported ${res.importedPlaylists} playlists, ${res.importedLikes} likes, ${res.importedHistory} history events.`);
      void loadData();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to import backup file');
    }
  }

  async function deleteHistoryRow(id: string) {
    await apiFetch(`/api/replay/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setHistory((prev) => prev.filter((r) => r.id !== id));
  }

  const stories = useMemo(() => {
    if (!summary) return [];
    return [
      { kicker: 'BASA Replay', heading: `${summary.totalMinutes.toLocaleString()} minutes`, sub: `Across ${summary.activeDays} active listening days.` },
      { kicker: 'Tracks & Plays', heading: `${summary.totalPlays.toLocaleString()} full plays`, sub: `${summary.uniqueTracks} unique songs explored.` },
      { kicker: 'Top Artist', heading: summary.topArtists[0]?.name ?? 'No plays yet', sub: summary.topArtists[0] ? `${summary.topArtists[0].plays} plays · ${Math.round(summary.topArtists[0].listenedMs / 60000)} min` : 'Play songs in BASA to build stats.' },
      { kicker: 'Most Replayed Track', heading: summary.topTracks[0]?.title ?? 'No tracks yet', sub: summary.topTracks[0] ? `${summary.topTracks[0].artist} · ${summary.topTracks[0].plays} plays` : '' },
      { kicker: 'Top Album', heading: summary.topAlbums[0]?.name ?? 'Keep listening', sub: summary.topAlbums[0] ? `${summary.topAlbums[0].artist}` : '' },
      { kicker: 'Peak Listening Hour', heading: formatHour(summary.peakHour), sub: 'Your most active hour of music.' },
      { kicker: 'Artists Discovered', heading: `${summary.uniqueArtists} artists`, sub: `${summary.uniqueAlbums} albums in rotation.` },
      { kicker: 'Share Your Replay', heading: 'Ready for your poster', sub: 'Export a crisp 1080×1920 Replay PNG anytime.' },
    ];
  }, [summary]);

  const toTrack = (item: { videoId: string; title: string; artist: string; album: string | null; artworkUrl: string | null }): Track => ({
    videoId: item.videoId,
    title: item.title,
    artists: [{ name: item.artist, id: null }],
    album: item.album ? { name: item.album, id: null } : null,
    durationSec: null,
    explicit: false,
    thumbnail: item.artworkUrl,
    index: null,
    plays: null,
  });

  return (
    <div className={settingsUi.centered}>
      <PageHeader title={tab === 'history' ? 'Listening History' : 'BASA Replay'} />
      <div className={settingsUi.body}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-1.5 rounded-[12px] bg-quinary p-1">
            {(['overview', 'history', 'backup'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className="rounded-[9px] px-3.5 py-1.5 type-callout-emphasized text-secondary capitalize transition-colors data-[active=true]:bg-surface data-[active=true]:text-primary"
                data-active={tab === t}
              >
                {t}
              </button>
            ))}
          </div>

          {tab === 'overview' && (
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => {
                  setStoryIdx(0);
                  setStoryOpen(true);
                }}
                disabled={!summary}
                className="flex items-center gap-1.5 rounded-pill bg-quinary px-3.5 py-1.5 type-callout-emphasized text-primary hover:bg-quinary/80 disabled:opacity-40"
              >
                <Sparkles size={14} className="text-key" />
                Stories
              </button>
              <button
                onClick={downloadPoster}
                disabled={!summary}
                className="flex items-center gap-1.5 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white disabled:opacity-40"
              >
                <Download size={14} />
                Poster PNG
              </button>
            </div>
          )}
        </div>

        {tab === 'overview' && (
          <>
            <div className="mb-4 flex flex-wrap gap-1.5">
              {PERIODS.map((p) => (
                <button
                  key={p.id}
                  onClick={() => setPeriod(p.id)}
                  className="rounded-pill border border-separator px-3.5 py-1 type-callout text-secondary data-[active=true]:border-key data-[active=true]:bg-key/15 data-[active=true]:text-key"
                  data-active={period === p.id}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {loading && !summary ? (
              <p className="py-10 text-center type-body text-secondary">Loading Replay analytics…</p>
            ) : summary ? (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-[12px] bg-quinary p-3.5">
                    <div className="type-callout text-secondary">Minutes</div>
                    <div className="mt-1 text-[24px] font-bold tabular-nums text-primary">{summary.totalMinutes.toLocaleString()}</div>
                  </div>
                  <div className="rounded-[12px] bg-quinary p-3.5">
                    <div className="type-callout text-secondary">Plays</div>
                    <div className="mt-1 text-[24px] font-bold tabular-nums text-primary">{summary.totalPlays.toLocaleString()}</div>
                  </div>
                  <div className="rounded-[12px] bg-quinary p-3.5">
                    <div className="type-callout text-secondary">Artists</div>
                    <div className="mt-1 text-[24px] font-bold tabular-nums text-primary">{summary.uniqueArtists}</div>
                  </div>
                  <div className="rounded-[12px] bg-quinary p-3.5">
                    <div className="type-callout text-secondary">Peak Hour</div>
                    <div className="mt-1 text-[24px] font-bold text-key">{formatHour(summary.peakHour)}</div>
                  </div>
                </div>

                <h2 className={settingsUi.sectionHeader}>24-Hour Listening Activity</h2>
                <section className={`${settingsUi.group} p-4`}>
                  <div className="flex h-24 items-end gap-1">
                    {summary.hourlyDistributionMs.map((ms, hour) => {
                      const pct = Math.max(4, Math.round((ms / maxHourMs) * 100));
                      return (
                        <div key={hour} className="group flex flex-1 flex-col items-center gap-1" title={`${formatHour(hour)}: ${Math.round(ms / 60000)} min`}>
                          <div className="w-full rounded-t-[3px] bg-key/75 transition-all group-hover:bg-key" style={{ height: `${pct}%` }} />
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-1.5 flex justify-between type-footnote text-tertiary">
                    <span>12 AM</span>
                    <span>6 AM</span>
                    <span>12 PM</span>
                    <span>6 PM</span>
                    <span>11 PM</span>
                  </div>
                </section>

                <h2 className={settingsUi.sectionHeader}>Top Songs</h2>
                <section className={settingsUi.group}>
                  {summary.topTracks.length === 0 ? (
                    <p className="p-4 type-callout text-secondary">No songs recorded in this period yet. Play music in BASA to build your Replay.</p>
                  ) : (
                    summary.topTracks.slice(0, 5).map((tr, i) => (
                      <button
                        key={tr.videoId}
                        onClick={() => playTrack(toTrack(tr), tr.artworkUrl, { title: 'BASA Replay', type: 'queue' })}
                        className={`${settingsUi.row} w-full text-start hover:bg-tracklist-hover`}
                      >
                        <span className="w-5 text-center type-callout-emphasized tabular-nums text-secondary">{i + 1}</span>
                        <Artwork src={tr.artworkUrl} displayWidth={40} radius="var(--radius-artwork-small)" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate type-body-emphasized text-primary">{tr.title}</div>
                          <div className="truncate type-callout text-secondary">{tr.artist}</div>
                        </div>
                        <span className="type-callout tabular-nums text-secondary">{tr.plays} plays</span>
                        <Play size={14} className="text-key" />
                      </button>
                    ))
                  )}
                </section>

                <h2 className={settingsUi.sectionHeader}>Top Artists</h2>
                <section className={settingsUi.group}>
                  {summary.topArtists.length === 0 ? (
                    <p className="p-4 type-callout text-secondary">No artists recorded in this period yet.</p>
                  ) : (
                    summary.topArtists.slice(0, 5).map((art, i) => (
                      <div key={art.name} className={settingsUi.row}>
                        <span className="w-5 text-center type-callout-emphasized tabular-nums text-secondary">{i + 1}</span>
                        <div className="min-w-0 flex-1 type-body-emphasized text-primary">{art.name}</div>
                        <span className="type-callout tabular-nums text-secondary">
                          {art.plays} plays · {Math.max(1, Math.round(art.listenedMs / 60000))} min
                        </span>
                      </div>
                    ))
                  )}
                </section>
              </>
            ) : null}
          </>
        )}

        {tab === 'history' && (
          <>
            <div className="mb-3 flex items-center gap-2">
              <History size={16} className="text-secondary" />
              <input
                type="search"
                value={historyFilter}
                onChange={(e) => setHistoryFilter(e.currentTarget.value)}
                placeholder="Filter history by song or artist"
                className="h-9 flex-1 rounded-[10px] border border-separator bg-quinary px-3 type-body text-primary"
              />
            </div>
            <section className={settingsUi.group}>
              {filteredHistory.length === 0 ? (
                <p className="p-4 type-callout text-secondary">No listening history events yet.</p>
              ) : (
                filteredHistory.map((row) => (
                  <div key={row.id} className={settingsUi.row}>
                    <button
                      onClick={() => playTrack(toTrack(row), row.artworkUrl, { title: 'Listening History', type: 'queue' })}
                      className="flex min-w-0 flex-1 items-center gap-3 text-start"
                    >
                      <Artwork src={row.artworkUrl} displayWidth={40} radius="var(--radius-artwork-small)" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate type-body text-primary">{row.title}</div>
                        <div className="truncate type-callout text-secondary">
                          {row.artist} · {new Date(row.startedAt).toLocaleString()}
                        </div>
                      </div>
                    </button>
                    <button
                      onClick={() => void deleteHistoryRow(row.id)}
                      className="p-1.5 text-tertiary hover:text-red"
                      aria-label={`Remove ${row.title} from history`}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))
              )}
            </section>
          </>
        )}

        {tab === 'backup' && (
          <section className={settingsUi.group}>
            <div className={settingsUi.controlRow}>
              <div>
                <div className="type-body-emphasized text-primary">Export BASA Backup</div>
                <div className="type-callout text-secondary">
                  Saves playlists, likes, listening history, and preferences (never exports API secrets or tokens).
                </div>
              </div>
              <button onClick={() => void downloadBackup()} className="flex items-center gap-1.5 rounded-pill bg-key-bg px-4 py-1.5 type-callout-emphasized text-white">
                <Download size={14} /> Export JSON
              </button>
            </div>
            <div className={settingsUi.controlRow}>
              <div>
                <div className="type-body-emphasized text-primary">Import Backup Archive</div>
                <div className="type-callout text-secondary">
                  Compatible with BASA Web backups and Android BASA/BitChord Backup.kt JSON exports.
                </div>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const f = e.currentTarget.files?.[0];
                  if (f) void handleImportBackup(f);
                }}
              />
              <button onClick={() => fileRef.current?.click()} className="flex items-center gap-1.5 rounded-pill bg-quinary px-4 py-1.5 type-callout-emphasized text-primary hover:bg-quinary/80">
                <Upload size={14} /> Import JSON
              </button>
            </div>
            {statusMsg && <p className="px-4 py-3 type-callout text-key">{statusMsg}</p>}
          </section>
        )}
      </div>

      {storyOpen && stories.length > 0 && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 backdrop-blur-md">
          <div className="relative flex w-full max-w-[390px] flex-col justify-between rounded-[24px] border border-white/15 bg-gradient-to-b from-[#2A0E18] via-[#0D0D0F] to-black p-7 text-white shadow-2xl min-h-[540px]">
            <div className="flex gap-1.5">
              {stories.map((_, i) => (
                <div key={i} className={`h-1 flex-1 rounded-full ${i <= storyIdx ? 'bg-[#FA2D48]' : 'bg-white/20'}`} />
              ))}
            </div>
            <button onClick={() => setStoryOpen(false)} className="absolute top-5 right-5 grid size-8 place-items-center rounded-full bg-white/10" aria-label="Close stories">
              <X size={16} />
            </button>
            <div className="my-auto py-8">
              <div className="type-callout-emphasized uppercase tracking-wider text-[#FA2D48]">{stories[storyIdx]?.kicker}</div>
              <div className="mt-3 text-[34px] font-extrabold leading-tight">{stories[storyIdx]?.heading}</div>
              <p className="mt-3 type-body text-white/75">{stories[storyIdx]?.sub}</p>
            </div>
            <div className="flex justify-between gap-3">
              <button
                onClick={() => setStoryIdx((i) => Math.max(0, i - 1))}
                disabled={storyIdx === 0}
                className="rounded-pill bg-white/10 px-4 py-2 type-callout-emphasized disabled:opacity-30"
              >
                Previous
              </button>
              {storyIdx < stories.length - 1 ? (
                <button
                  onClick={() => setStoryIdx((i) => Math.min(stories.length - 1, i + 1))}
                  className="rounded-pill bg-[#FA2D48] px-5 py-2 type-callout-emphasized text-white"
                >
                  Next
                </button>
              ) : (
                <button
                  onClick={() => {
                    downloadPoster();
                    setStoryOpen(false);
                  }}
                  className="rounded-pill bg-[#FA2D48] px-5 py-2 type-callout-emphasized text-white"
                >
                  Download Poster
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
