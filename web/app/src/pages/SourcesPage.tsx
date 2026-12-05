import { useCallback, useEffect, useState } from 'react';
import { Activity, FolderOpen, Globe, Play, Plus, Search, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Artwork } from '@/components/music/Artwork';
import { playList } from '@/components/music/play';
import type { Track } from '@/data/music/types';
import { apiFetch } from '@/lib/apiClient';
import { useAppSettings } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

interface SourceItem {
  id: string;
  kind: 'addon' | 'module_index' | 'webdav';
  name: string;
  baseUrl: string;
  enabled: boolean;
  sortOrder: number;
  hasCredentials: boolean;
  lastHealth: { ok?: boolean; status?: number; latencyMs?: number } | null;
}

interface IdentifyResult {
  kind: 'addon' | 'module_index' | 'webdav';
  name: string;
  baseUrl: string;
  requiresAuth?: boolean;
  config?: Record<string, unknown>;
}

interface SourceTrackResult {
  videoId: string;
  title: string;
  artists: { name: string; id: string | null }[];
  album: { name: string; id: string | null } | null;
  durationSec: number | null;
  thumbnail: string | null;
  sourceName?: string;
  audioQuality?: string | null;
  streamUrl?: string;
}

export default function SourcesPage() {
  const jiosaavnOptIn = useAppSettings((s) => s.jiosaavnOptIn);
  const setSetting = useAppSettings((s) => s.setSetting);

  const [sources, setSources] = useState<SourceItem[]>([]);
  const [urlInput, setUrlInput] = useState('');
  const [identified, setIdentified] = useState<IdentifyResult | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<SourceTrackResult[]>([]);
  const [searching, setSearching] = useState(false);

  const [davBrowseSource, setDavBrowseSource] = useState<string | null>(null);
  const [davFiles, setDavFiles] = useState<SourceTrackResult[]>([]);

  const [confirmingJioSaavn, setConfirmingJioSaavn] = useState(false);

  const loadSources = useCallback(async () => {
    const res = await apiFetch<{ sources: SourceItem[] }>('/api/sources');
    setSources(res.sources);
  }, []);

  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  async function identifyUrl(e: React.FormEvent) {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setBusy(true);
    setMessage(null);
    setIdentified(null);
    try {
      const res = await apiFetch<IdentifyResult>('/api/sources/identify', {
        method: 'POST',
        body: JSON.stringify({ url: urlInput.trim() }),
      });
      setIdentified(res);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not identify external source URL');
    } finally {
      setBusy(false);
    }
  }

  async function addIdentified() {
    if (!identified) return;
    setBusy(true);
    try {
      await apiFetch('/api/sources', {
        method: 'POST',
        body: JSON.stringify({
          kind: identified.kind,
          name: identified.name,
          baseUrl: identified.baseUrl,
          config: identified.config || {},
          credentials: identified.kind === 'webdav' && username ? { username, password } : null,
        }),
      });
      setIdentified(null);
      setUrlInput('');
      setUsername('');
      setPassword('');
      setMessage(`Added ${identified.name}`);
      await loadSources();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Failed to save source');
    } finally {
      setBusy(false);
    }
  }

  async function toggleSource(item: SourceItem) {
    await apiFetch(`/api/sources/${encodeURIComponent(item.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !item.enabled }),
    });
    await loadSources();
  }

  async function testSource(item: SourceItem) {
    const res = await apiFetch<{ ok: boolean; status?: number; latencyMs?: number }>(`/api/sources/${encodeURIComponent(item.id)}/test`, {
      method: 'POST',
    });
    setMessage(`${item.name}: ${res.ok ? `Healthy (${res.latencyMs ?? 0} ms)` : `Status ${res.status ?? 'unreachable'}`}`);
    await loadSources();
  }

  async function deleteSource(item: SourceItem) {
    await apiFetch(`/api/sources/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    await loadSources();
  }

  async function browseWebDav(item: SourceItem) {
    setDavBrowseSource(item.name);
    const res = await apiFetch<{ files: SourceTrackResult[] }>(`/api/sources/webdav/${encodeURIComponent(item.id)}/files`);
    setDavFiles(res.files);
  }

  async function runSourceSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!searchQ.trim()) return;
    setSearching(true);
    try {
      const res = await apiFetch<{ results: SourceTrackResult[] }>(
        `/api/sources/search?q=${encodeURIComponent(searchQ.trim())}&jiosaavn=${jiosaavnOptIn ? 'true' : 'false'}`,
      );
      setSearchResults(res.results);
    } finally {
      setSearching(false);
    }
  }

  const playFromResults = (list: SourceTrackResult[], idx: number, title: string) => {
    const tracks: Track[] = list.map((r) => ({
      videoId: r.videoId,
      title: r.title,
      artists: r.artists.length ? r.artists : [{ name: r.sourceName || 'Source', id: null }],
      album: r.album,
      durationSec: r.durationSec,
      explicit: false,
      thumbnail: r.thumbnail,
      index: null,
      plays: null,
    }));
    playList(tracks, idx, { source: { title, type: 'queue' } });
  };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Music Sources & Addons" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.controlRow}>
            <div>
              <div className="type-body-emphasized text-primary">JioSaavn Built-In Source</div>
              <div className="type-callout text-secondary">
                Optional AAC up to 320 kbps source (disabled by default; requires opt-in confirmation)
              </div>
            </div>
            <input
              type="checkbox"
              className="h-5 w-5 accent-[#fa2d48]"
              checked={jiosaavnOptIn}
              onChange={(e) => {
                if (e.currentTarget.checked) {
                  setConfirmingJioSaavn(true);
                } else {
                  setConfirmingJioSaavn(false);
                  setSetting('jiosaavnOptIn', false);
                }
              }}
            />
          </div>
          {confirmingJioSaavn && !jiosaavnOptIn && (
            <div className="border-t border-separator bg-quinary px-4 py-3">
              <p className="type-callout text-primary">
                Enable JioSaavn? Catalogue matching compares title, artist, and duration and can occasionally pick an alternate edit. Streams are lossy AAC (up to 320 kbps when flagged `320kbps=true`, never lossless).
              </p>
              <div className="mt-2.5 flex gap-2">
                <button
                  onClick={() => {
                    setSetting('jiosaavnOptIn', true);
                    setConfirmingJioSaavn(false);
                  }}
                  className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white"
                >
                  Confirm & Enable
                </button>
                <button
                  onClick={() => setConfirmingJioSaavn(false)}
                  className="rounded-pill bg-surface px-3.5 py-1 type-callout text-secondary"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </section>

        <h2 className={settingsUi.sectionHeader}>Add External Source (Addon, Module Index, WebDAV)</h2>
        <section className={`${settingsUi.group} p-4`}>
          <form onSubmit={(e) => void identifyUrl(e)} className="flex gap-2">
            <input
              type="url"
              required
              value={urlInput}
              onChange={(e) => setUrlInput(e.currentTarget.value)}
              placeholder="https://addon.example.com  or WebDAV server URL"
              className="h-9 flex-1 rounded-[10px] border border-separator bg-quinary px-3 type-body text-primary"
            />
            <button disabled={busy} className="rounded-pill bg-key-bg px-4 type-callout-emphasized text-white disabled:opacity-40">
              {busy ? 'Probing…' : 'Identify'}
            </button>
          </form>

          {identified && (
            <div className="mt-3 rounded-[10px] border border-separator bg-quinary p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="type-body-emphasized text-primary">{identified.name}</div>
                  <div className="type-callout text-secondary">
                    Detected type: <span className="uppercase text-key">{identified.kind}</span> · {identified.baseUrl}
                  </div>
                </div>
                <button onClick={() => void addIdentified()} className="flex items-center gap-1 rounded-pill bg-key-bg px-3.5 py-1.5 type-callout-emphasized text-white">
                  <Plus size={14} /> Add
                </button>
              </div>
              {identified.kind === 'webdav' && (
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.currentTarget.value)}
                    placeholder="WebDAV username (optional)"
                    className="h-8 rounded-[8px] border border-separator bg-surface px-2.5 type-callout text-primary"
                  />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.currentTarget.value)}
                    placeholder="Password (optional)"
                    className="h-8 rounded-[8px] border border-separator bg-surface px-2.5 type-callout text-primary"
                  />
                </div>
              )}
            </div>
          )}
          {message && <p className="mt-2.5 type-callout text-key">{message}</p>}
        </section>

        <h2 className={settingsUi.sectionHeader}>Configured Sources ({sources.length})</h2>
        <section className={settingsUi.group}>
          {sources.length === 0 ? (
            <p className="p-4 type-callout text-secondary">No custom external addons or WebDAV servers added yet.</p>
          ) : (
            sources.map((src) => (
              <div key={src.id} className={settingsUi.row}>
                <Globe size={18} className={src.enabled ? 'text-key' : 'text-tertiary'} />
                <div className="min-w-0 flex-1">
                  <div className="truncate type-body-emphasized text-primary">{src.name}</div>
                  <div className="truncate type-callout text-secondary">
                    {src.kind.toUpperCase()} · {src.baseUrl}
                    {src.lastHealth ? ` · ${src.lastHealth.ok ? 'Online' : 'Offline'}` : ''}
                  </div>
                </div>
                {src.kind === 'webdav' && (
                  <button onClick={() => void browseWebDav(src)} className="rounded-pill bg-quinary px-2.5 py-1 type-footnote text-primary" title="Browse WebDAV files">
                    <FolderOpen size={14} />
                  </button>
                )}
                <button onClick={() => void testSource(src)} className="rounded-pill bg-quinary px-2.5 py-1 type-footnote text-primary" title="Health check">
                  <Activity size={14} />
                </button>
                <input type="checkbox" className="h-4 w-4 accent-[#fa2d48]" checked={src.enabled} onChange={() => void toggleSource(src)} />
                <button onClick={() => void deleteSource(src)} className="p-1 text-tertiary hover:text-red" aria-label={`Delete ${src.name}`}>
                  <Trash2 size={15} />
                </button>
              </div>
            ))
          )}
        </section>

        {davBrowseSource && (
          <>
            <h2 className={settingsUi.sectionHeader}>WebDAV Files · {davBrowseSource}</h2>
            <section className={settingsUi.group}>
              {davFiles.map((f, i) => (
                <button key={f.videoId} onClick={() => playFromResults(davFiles, i, davBrowseSource)} className={`${settingsUi.row} w-full text-start hover:bg-tracklist-hover`}>
                  <Play size={14} className="text-key" />
                  <span className="truncate type-body text-primary">{f.title}</span>
                </button>
              ))}
            </section>
          </>
        )}

        <h2 className={settingsUi.sectionHeader}>Search External Sources & JioSaavn</h2>
        <section className={`${settingsUi.group} p-4`}>
          <form onSubmit={(e) => void runSourceSearch(e)} className="mb-3 flex gap-2">
            <input
              type="search"
              value={searchQ}
              onChange={(e) => setSearchQ(e.currentTarget.value)}
              placeholder="Search tracks across Addons & JioSaavn"
              className="h-9 flex-1 rounded-[10px] border border-separator bg-quinary px-3 type-body text-primary"
            />
            <button disabled={searching} className="flex items-center gap-1.5 rounded-pill bg-key-bg px-4 type-callout-emphasized text-white">
              <Search size={14} /> Search
            </button>
          </form>
          {searchResults.length > 0 && (
            <div className="divide-y divide-separator">
              {searchResults.map((res, idx) => (
                <button
                  key={res.videoId}
                  onClick={() => playFromResults(searchResults, idx, 'External Sources')}
                  className="flex w-full items-center gap-3 py-2 text-start hover:bg-tracklist-hover"
                >
                  <Artwork src={res.thumbnail} displayWidth={40} radius="var(--radius-artwork-small)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate type-body-emphasized text-primary">{res.title}</div>
                    <div className="truncate type-callout text-secondary">
                      {res.artists.map((a) => a.name).join(', ')} · {res.sourceName} {res.audioQuality ? `(${res.audioQuality})` : ''}
                    </div>
                  </div>
                  <Play size={15} className="text-key" />
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
