import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, ChevronRight, Globe, HardDrive, Link2, Music, Radio, SlidersHorizontal, Speaker, Upload } from 'lucide-react';
import { PrefetchLink } from '@/components/PrefetchLink';
import { apiFetch } from '@/lib/apiClient';
import { dspEngine } from '@/playback/audio/dspChain';
import { useAppSettings, type AudioQualityTier, type DownloadQualityTier, type ThemeMode } from '@/state/appSettings';
import { settingsUi } from './settingsStyles';

interface IntegrationsStatus {
  configured: {
    google: boolean;
    spotify: boolean;
    lastfm: boolean;
    listenbrainz: boolean;
    discordIpc: boolean;
  };
  accounts: Record<string, { connected: boolean; displayName: string; providerUserId: string } | undefined>;
  discordIpc: { connected: boolean; user?: { username?: string } | null; error?: string | null };
}

export function BasaExtraSettingsSections() {
  const s = useAppSettings();
  const [status, setStatus] = useState<IntegrationsStatus | null>(null);
  const [outputDevices, setOutputDevices] = useState<{ deviceId: string; label: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [lbToken, setLbToken] = useState('');
  const [lfmUser, setLfmUser] = useState('');
  const [lfmPass, setLfmPass] = useState('');
  const [lfmKey, setLfmKey] = useState('');
  const [lfmSecret, setLfmSecret] = useState('');
  const [showLfmForm, setShowLfmForm] = useState(false);
  const [showLbForm, setShowLbForm] = useState(false);
  const takeoutRef = useRef<HTMLInputElement>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch<IntegrationsStatus>('/api/integrations/status');
      setStatus(res);
    } catch {
      // Ignore offline
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    if (navigator.mediaDevices?.enumerateDevices) {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((devs) => {
          const outs = devs
            .filter((d) => d.kind === 'audiooutput' && d.deviceId)
            .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Audio Output ${i + 1}` }));
          setOutputDevices(outs);
        })
        .catch(() => {});
    }
  }, [loadStatus]);

  async function pickAudioOutputBrowser() {
    const md = navigator.mediaDevices as MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
    if (md?.selectAudioOutput) {
      try {
        const picked = await md.selectAudioOutput();
        s.setSetting('preferredOutputDeviceId', picked.deviceId);
        void dspEngine.setOutputDevice(picked.deviceId);
        setMsg(`Audio output switched to ${picked.label || 'selected speaker'}.`);
        return;
      } catch {
        // User cancelled or blocked
      }
    }
  }

  async function connectGoogleOAuth() {
    try {
      const { url } = await apiFetch<{ url: string }>('/api/integrations/google/auth-url');
      window.location.href = url;
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Google OAuth is not configured on this server.');
    }
  }

  async function disconnectProvider(provider: 'google' | 'lastfm' | 'listenbrainz') {
    if (provider === 'google') {
      await apiFetch('/api/integrations/google/disconnect', { method: 'POST' }).catch(() => {});
    } else {
      await apiFetch(`/api/integrations/${provider}/disconnect`, { method: 'POST' });
    }
    await loadStatus();
  }

  async function uploadTakeout(file: File) {
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const res = await apiFetch<{ imported?: number }>('/api/integrations/google/takeout', {
        method: 'POST',
        body: JSON.stringify(parsed),
      });
      setMsg(`Imported ${res.imported ?? 0} watch history entries from Google Takeout.`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Invalid Takeout JSON file');
    }
  }

  async function submitLastFm(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiFetch('/api/integrations/lastfm/connect', {
        method: 'POST',
        body: JSON.stringify({
          username: lfmUser,
          password: lfmPass,
          ...(lfmKey ? { apiKey: lfmKey } : {}),
          ...(lfmSecret ? { apiSecret: lfmSecret } : {}),
        }),
      });
      setShowLfmForm(false);
      setLfmPass('');
      setMsg('Connected Last.fm scrobbling.');
      await loadStatus();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Last.fm authentication failed');
    }
  }

  async function submitListenBrainz(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiFetch('/api/integrations/listenbrainz/connect', {
        method: 'POST',
        body: JSON.stringify({ token: lbToken }),
      });
      setShowLbForm(false);
      setLbToken('');
      setMsg('Connected ListenBrainz scrobbling.');
      await loadStatus();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Invalid ListenBrainz token');
    }
  }

  const googleAcc = status?.accounts.google;
  const lastfmAcc = status?.accounts.lastfm;
  const lbAcc = status?.accounts.listenbrainz;

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Appearance & Visuals</h2>
      <section className={settingsUi.group}>
        <label className={settingsUi.controlRow}>
          <span>Theme Mode</span>
          <select
            className={settingsUi.select}
            value={s.themeMode}
            onChange={(e) => s.setSetting('themeMode', e.currentTarget.value as ThemeMode)}
          >
            <option value="dark">Dark (Obsidian)</option>
            <option value="light">Light</option>
            <option value="system">System Default</option>
          </select>
        </label>
        <div className={settingsUi.controlRow}>
          <div>
            <div className="type-body text-primary">Liquid Glass Surfaces</div>
            <div className="type-callout text-secondary">Frosted translucent chrome and player pills</div>
          </div>
          <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.liquidGlass} onChange={(e) => s.setSetting('liquidGlass', e.currentTarget.checked)} />
        </div>
        <div className={settingsUi.controlRow}>
          <span>Reduce Dynamic Blur</span>
          <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.reduceDynamicBlur} onChange={(e) => s.setSetting('reduceDynamicBlur', e.currentTarget.checked)} />
        </div>
        <div className={settingsUi.controlRow}>
          <span>Reduce Motion & Mesh Animations</span>
          <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.reduceAnimation} onChange={(e) => s.setSetting('reduceAnimation', e.currentTarget.checked)} />
        </div>
        <div className={settingsUi.controlRow}>
          <span>Full-Bleed Artwork</span>
          <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.fullBleedArtwork} onChange={(e) => s.setSetting('fullBleedArtwork', e.currentTarget.checked)} />
        </div>
        <div className={settingsUi.controlRow}>
          <span>Show Stats for Nerds</span>
          <input type="checkbox" className="h-5 w-5 accent-[#fa2d48]" checked={s.showNerdStats} onChange={(e) => s.setSetting('showNerdStats', e.currentTarget.checked)} />
        </div>
      </section>

      <h2 className={settingsUi.sectionHeader}>Audio Quality & DSP Hardware</h2>
      <section className={settingsUi.group}>
        <label className={settingsUi.controlRow}>
          <span>Wi-Fi Streaming Quality</span>
          <select
            className={settingsUi.select}
            value={s.audioQualityWifi}
            onChange={(e) => s.setSetting('audioQualityWifi', e.currentTarget.value as AudioQualityTier)}
          >
            <option value="LOSSLESS">Lossless / Best Available</option>
            <option value="HIGH">High (Opus / AAC 256+)</option>
            <option value="MEDIUM">Medium (128kbps)</option>
            <option value="LOW">Data Saver (64kbps)</option>
          </select>
        </label>
        <label className={settingsUi.controlRow}>
          <span>Cellular Streaming Quality</span>
          <select
            className={settingsUi.select}
            value={s.audioQualityCellular}
            onChange={(e) => s.setSetting('audioQualityCellular', e.currentTarget.value as AudioQualityTier)}
          >
            <option value="HIGH">High</option>
            <option value="MEDIUM">Medium</option>
            <option value="LOW">Data Saver</option>
            <option value="LOSSLESS">Lossless</option>
          </select>
        </label>
        <label className={settingsUi.controlRow}>
          <span>Offline Cache Quality</span>
          <select
            className={settingsUi.select}
            value={s.downloadQuality}
            onChange={(e) => s.setSetting('downloadQuality', e.currentTarget.value as DownloadQualityTier)}
          >
            <option value="LOSSLESS">Lossless / Best</option>
            <option value="HIGH">High</option>
            <option value="STANDARD">Standard</option>
          </select>
        </label>
        <div className={settingsUi.controlRow}>
          <div className="flex items-center gap-2">
            <Speaker size={16} className="text-secondary" />
            <span>Audio Output Device</span>
          </div>
          <div className="flex items-center gap-2">
            {outputDevices.length > 0 && (
              <select
                className={settingsUi.select}
                value={s.preferredOutputDeviceId}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  s.setSetting('preferredOutputDeviceId', id);
                  void dspEngine.setOutputDevice(id);
                }}
              >
                <option value="">System Default</option>
                {outputDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                ))}
              </select>
            )}
            {'selectAudioOutput' in (navigator.mediaDevices || {}) && (
              <button onClick={() => void pickAudioOutputBrowser()} className={settingsUi.inlineButton}>
                Choose Speaker
              </button>
            )}
          </div>
        </div>
        <PrefetchLink to="/equalizer" className={settingsUi.linkRow}>
          <SlidersHorizontal size={18} className="text-key" />
          <span className={settingsUi.integrationName}>Equalizer, TonePad & Automix DSP</span>
          <span className={settingsUi.value}>
            {s.equalizerEnabled ? s.equalizerPreset : 'Off'}
            <ChevronRight size={16} />
          </span>
        </PrefetchLink>
      </section>

      <h2 className={settingsUi.sectionHeader}>Library, Local Audio & External Sources</h2>
      <section className={settingsUi.group}>
        <PrefetchLink to="/sources" className={settingsUi.linkRow}>
          <Globe size={18} className="text-key" />
          <span className={settingsUi.integrationName}>Music Sources, Addons & JioSaavn</span>
          <ChevronRight size={16} className={settingsUi.chevron} />
        </PrefetchLink>
        <PrefetchLink to="/local" className={settingsUi.linkRow}>
          <Music size={18} className="text-key" />
          <span className={settingsUi.integrationName}>Local Music Files (FLAC/ALAC/MP3)</span>
          <ChevronRight size={16} className={settingsUi.chevron} />
        </PrefetchLink>
        <PrefetchLink to="/offline" className={settingsUi.linkRow}>
          <HardDrive size={18} className="text-key" />
          <span className={settingsUi.integrationName}>Offline Cache ({s.audioCacheLimitMb} MB Limit)</span>
          <ChevronRight size={16} className={settingsUi.chevron} />
        </PrefetchLink>
        <PrefetchLink to="/replay" className={settingsUi.linkRow}>
          <BarChart3 size={18} className="text-key" />
          <span className={settingsUi.integrationName}>BASA Replay, History & JSON Backup</span>
          <ChevronRight size={16} className={settingsUi.chevron} />
        </PrefetchLink>
      </section>

      <h2 className={settingsUi.sectionHeader}>Google OAuth, Takeout & Scrobbling</h2>
      <section className={settingsUi.group}>
        <div className={settingsUi.integration}>
          <Link2 size={17} className="text-key" />
          <div className="min-w-0 flex-1">
            <div className="type-body text-primary">Google / YouTube Account</div>
            <div className="type-callout text-secondary">
              {googleAcc ? `Connected as ${googleAcc.displayName}` : 'Optional OAuth 2.0 library & playlist sync'}
            </div>
          </div>
          {googleAcc ? (
            <button onClick={() => void disconnectProvider('google')} className={settingsUi.inlineButton}>Disconnect</button>
          ) : (
            <button onClick={() => void connectGoogleOAuth()} className={settingsUi.inlineButton}>Connect</button>
          )}
        </div>

        <div className={settingsUi.integrationPlain}>
          <Upload size={17} className="text-secondary" />
          <span className={settingsUi.integrationName}>Import Google Takeout Watch History</span>
          <input
            ref={takeoutRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) void uploadTakeout(f);
            }}
          />
          <button onClick={() => takeoutRef.current?.click()} className={settingsUi.inlineButton}>Upload JSON</button>
        </div>

        <div className={settingsUi.integrationPlain}>
          <Radio size={17} className="text-[#d51007]" />
          <div className="min-w-0 flex-1">
            <div className="type-body text-primary">Last.fm Scrobbling</div>
            <div className="type-callout text-secondary">{lastfmAcc ? `Signed in as ${lastfmAcc.displayName}` : 'Not connected'}</div>
          </div>
          {lastfmAcc ? (
            <button onClick={() => void disconnectProvider('lastfm')} className={settingsUi.inlineButton}>Disconnect</button>
          ) : (
            <button onClick={() => setShowLfmForm((v) => !v)} className={settingsUi.inlineButton}>Connect</button>
          )}
        </div>
        {showLfmForm && !lastfmAcc && (
          <form onSubmit={(e) => void submitLastFm(e)} className="grid gap-2 border-t border-separator px-4 py-3 sm:grid-cols-2">
            <input required value={lfmUser} onChange={(e) => setLfmUser(e.currentTarget.value)} placeholder="Last.fm username" className="h-8 rounded border border-separator bg-quinary px-2.5 type-callout text-primary" />
            <input required type="password" value={lfmPass} onChange={(e) => setLfmPass(e.currentTarget.value)} placeholder="Last.fm password" className="h-8 rounded border border-separator bg-quinary px-2.5 type-callout text-primary" />
            <input value={lfmKey} onChange={(e) => setLfmKey(e.currentTarget.value)} placeholder="API Key (optional if in .env)" className="h-8 rounded border border-separator bg-quinary px-2.5 type-callout text-primary" />
            <input type="password" value={lfmSecret} onChange={(e) => setLfmSecret(e.currentTarget.value)} placeholder="API Secret (optional if in .env)" className="h-8 rounded border border-separator bg-quinary px-2.5 type-callout text-primary" />
            <button type="submit" className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white sm:col-span-2">Sign in to Last.fm</button>
          </form>
        )}

        <div className={settingsUi.integrationPlain}>
          <Radio size={17} className="text-[#eb743b]" />
          <div className="min-w-0 flex-1">
            <div className="type-body text-primary">ListenBrainz Scrobbling</div>
            <div className="type-callout text-secondary">{lbAcc ? `Signed in as ${lbAcc.displayName}` : 'Not connected'}</div>
          </div>
          {lbAcc ? (
            <button onClick={() => void disconnectProvider('listenbrainz')} className={settingsUi.inlineButton}>Disconnect</button>
          ) : (
            <button onClick={() => setShowLbForm((v) => !v)} className={settingsUi.inlineButton}>Connect</button>
          )}
        </div>
        {showLbForm && !lbAcc && (
          <form onSubmit={(e) => void submitListenBrainz(e)} className="flex gap-2 border-t border-separator px-4 py-3">
            <input required value={lbToken} onChange={(e) => setLbToken(e.currentTarget.value)} placeholder="Paste ListenBrainz User Token" className="h-8 flex-1 rounded border border-separator bg-quinary px-2.5 type-callout text-primary" />
            <button type="submit" className="rounded-pill bg-key-bg px-3.5 py-1 type-callout-emphasized text-white">Save</button>
          </form>
        )}
      </section>
      {msg && <p className={settingsUi.footer}>{msg}</p>}
    </>
  );
}
