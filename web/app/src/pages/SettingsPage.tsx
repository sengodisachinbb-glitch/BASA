import { ChevronRight, Users } from 'lucide-react';
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';
import { MdOutlineExtension } from 'react-icons/md';
import { SiApplemusic, SiDiscord, SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { PageHeader } from '@/components/PageHeader';
import { PrefetchLink } from '@/components/PrefetchLink';
import { getProviderConnectionState, providerStateLabel, useIntegrationsStatus } from '@/data/integrations';
import { useDiscord } from '@/extension/useDiscord';
import { useExtension } from '@/extension/useExtension';
import { useSpotifyAuth } from '@/extension/useSpotifyAuth';
import { useYtAuth } from '@/extension/useYtAuth';
import { useParty } from '@/party/useParty';
import { useHistorySettings } from '@/playback/historyReporting';
import { usePlayer } from '@/state/player';
import { AppleMusicIntegration, AppleMusicToggles, CanvasToggle, LyricSourcesAccess, Toggle } from './IntegrationSettings';
import { BasaExtraSettingsSections } from './SettingsExtraSections';
import { settingsUi } from './settingsStyles';

const LyricsSettings = lazy(() => import('@/shell/LyricsSettings').then((m) => ({ default: m.LyricsSettings })));

/** An integration's coloured glyph, as on the Extension page. */
function Glyph({ Icon, color, ink }: { Icon: ComponentType<{ size?: number }>; color: string; ink?: string }) {
  return (
    <span className={settingsUi.integrationIcon} style={{ backgroundColor: color, ...(ink && { color: ink }) }}>
      <Icon size={15} />
    </span>
  );
}

/** A row that opens a page of its own. */
function LinkRow({ to, icon, title, value }: { to: string; icon?: ReactNode; title: string; value?: string | null }) {
  return (
    <PrefetchLink to={to} className={`${icon ? settingsUi.integration : settingsUi.integrationPlain} ${settingsUi.linkRow}`}>
      {icon}
      <span className={settingsUi.integrationName}>{title}</span>
      <span className={settingsUi.value}>
        {value}
        <ChevronRight size={16} />
      </span>
    </PrefetchLink>
  );
}

/**
 * Settings: Account & Integrations (Google/YouTube Music, Spotify, Discord,
 * optional Companion Extension), Listen Together, playback, audio & lyrics.
 */
export default function SettingsPage() {
  const extension = useExtension();
  const integrations = useIntegrationsStatus();
  const yt = useYtAuth();
  const spotifyAuth = useSpotifyAuth();
  const discord = useDiscord();
  const party = useParty();
  const autoplay = usePlayer((s) => s.autoplay);
  const crossfadeSec = usePlayer((s) => s.crossfadeSec);
  const shareHistory = useHistorySettings((s) => s.share);
  const setShareHistory = useHistorySettings((s) => s.setShare);
  const { setAutoplay, setCrossfade } = usePlayer.getState();
  const [lyrics, setLyrics] = useState(false);
  const present = extension.state === 'present';
  const canShareHistory = present && extension.extension.info.capabilities.includes('yt.stats');

  const googleState = getProviderConnectionState(integrations.data, integrations.isLoading, 'google');
  const googleAccount = integrations.data?.accounts?.google ?? null;
  let youtubeValue = providerStateLabel(googleState, googleAccount);
  if (yt.state === 'ready' && yt.auth.connected && yt.auth.active) {
    youtubeValue = `Connected · ${yt.auth.active.name}`;
  }

  const spotifyState = getProviderConnectionState(integrations.data, integrations.isLoading, 'spotify');
  const spotifyAccount = integrations.data?.accounts?.spotify ?? null;
  let spotifyValue = providerStateLabel(spotifyState, spotifyAccount);
  if (spotifyAuth.state === 'ready' && spotifyAuth.auth.signedIn && spotifyAuth.auth.user) {
    spotifyValue = `Connected · ${spotifyAuth.auth.user.name}`;
  }

  const discordText =
    discord.state === 'ready' && discord.discord.connected
      ? discord.discord.enabled
        ? 'On'
        : 'Off'
      : discord.state === 'ready' && discord.discord.available
        ? 'Not connected'
        : null;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Settings" />
      <div className={settingsUi.body}>
        <h2 className={settingsUi.sectionHeader}>Account & Integrations</h2>
        <section className={settingsUi.group}>
          <LinkRow
            to="/settings/youtube"
            icon={<Glyph Icon={SiYoutubemusic} color="#ffffff" ink="#ff0033" />}
            title="YouTube Music"
            value={youtubeValue}
          />
          <LinkRow
            to="/spotify"
            icon={<Glyph Icon={SiSpotify} color="#1ed760" />}
            title="Spotify"
            value={spotifyValue}
          />
          {present && discord.state === 'ready' && discord.discord.available && (
            <LinkRow to="/settings/discord" icon={<Glyph Icon={SiDiscord} color="#5865f2" />} title="Discord" value={discordText} />
          )}
          <LinkRow
            to="/extension"
            icon={<Glyph Icon={MdOutlineExtension} color="#636366" />}
            title="Companion Extension (Optional)"
            value={present ? `v${extension.extension.info.version}` : 'Standalone Mode Active'}
          />
        </section>
        <section className={`${settingsUi.group} mt-3 empty:hidden`}>
          <Toggle
            label="Share Listening Activity to YouTube"
            detail={
              canShareHistory
                ? 'Songs you play here go to your YouTube Music history and shape its recommendations.'
                : 'Requires the optional BASA Companion Extension with yt.stats capability: YouTube Data API v3 does not expose a write endpoint for watch history.'
            }
            checked={canShareHistory && shareHistory}
            disabled={!canShareHistory}
            onChange={setShareHistory}
          />
          <CanvasToggle />
        </section>

        <h2 className={settingsUi.sectionHeader}>Apple Music</h2>
        <section className={settingsUi.group}>
          <div className={settingsUi.integration}>
            <Glyph Icon={SiApplemusic} color="#fa2d48" />
            <span className={settingsUi.integrationName}>Metadata & Artwork Access</span>
            {present ? <AppleMusicIntegration /> : <span className={settingsUi.value}>Built-in server proxy</span>}
          </div>
          <AppleMusicToggles />
        </section>
        <p className={settingsUi.footer}>From Apple Music’s public pages. No Apple Music account or sign-in needed.</p>

        <h2 className={settingsUi.sectionHeader}>Listen Together</h2>
        <section className={settingsUi.group}>
          <LinkRow
            to="/settings/listen-together"
            icon={<Glyph Icon={Users} color="#fa2d48" />}
            title="Listen Together"
            value={party.code ? `In party ${party.code}` : 'Listen in sync with friends'}
          />
        </section>

        <h2 className={settingsUi.sectionHeader}>Playback</h2>
        <section className={settingsUi.group}>
          <Toggle
            label="AutoPlay"
            detail="When the queue ends, keep playing similar music."
            checked={autoplay}
            onChange={setAutoplay}
          />
          <div className={settingsUi.controlRow}>
            <span>Crossfade ({crossfadeSec === 0 ? 'Gapless Off' : `${crossfadeSec}s`})</span>
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={0}
                max={12}
                step={1}
                aria-label="Crossfade seconds"
                value={crossfadeSec}
                onChange={(e) => setCrossfade(Number(e.currentTarget.value))}
                className="w-32 accent-[#fa2d48]"
              />
              <select className={settingsUi.select} value={crossfadeSec} onChange={(e) => setCrossfade(Number(e.currentTarget.value))}>
                {Array.from({ length: 13 }, (_, seconds) => (
                  <option key={seconds} value={seconds}>
                    {seconds === 0 ? 'Off (Gapless)' : `${seconds}s`}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </section>

        <h2 className={settingsUi.sectionHeader}>Lyrics</h2>
        <section className={settingsUi.group}>
          <button className={`${settingsUi.integrationPlain} ${settingsUi.linkRow}`} onClick={() => setLyrics(true)}>
            <span className={settingsUi.integrationName}>Lyric Sources</span>
            <span className={settingsUi.value}>
              Order, sources, syllable timing
              <ChevronRight size={16} />
            </span>
          </button>
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>Lyric Sources Access</span>
            {present ? <LyricSourcesAccess /> : <span className={settingsUi.value}>Built-in server proxy</span>}
          </div>
        </section>
        <BasaExtraSettingsSections />
      </div>
      {lyrics && (
        <Suspense fallback={null}>
          <LyricsSettings onClose={() => setLyrics(false)} />
        </Suspense>
      )}
    </div>
  );
}
