import {
  BarChart3,
  Clock,
  Disc3,
  Download,
  FolderOpen,
  HardDrive,
  ListMusic,
  Monitor,
  Moon,
  Plus,
  Radio,
  Settings,
  Sliders,
  Sun,
} from 'lucide-react';
import { useState } from 'react';
import { SiSpotify } from 'react-icons/si';
import { useNavigate } from 'react-router';
import { PrefetchLink, PrefetchNavLink } from '@/components/PrefetchLink';
import { LogoMark } from '@/components/icons/LogoMark';
import {
  AlbumsIcon,
  AllPlaylistsIcon,
  ArtistsIcon,
  HomeIcon,
  MadeForYouIcon,
  NewIcon,
  RecentlyAddedIcon,
  SearchIcon,
  SongsIcon,
  type NavIconProps,
} from '@/components/icons/NavIcons';
import { hrefFor } from '@/components/music/links';
import { LIBRARY_SECTIONS, type LibrarySection } from '@/data/music/library';
import { useCreateLocalPlaylist, useLibraryPlaylists } from '@/data/music/queries';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { usePwa } from '@/lib/pwa';
import { useAppSettings, type ThemeMode } from '@/state/appSettings';
import { useUi } from '@/state/ui';
import { AccountButton } from './AccountButton';

interface NavItem {
  to: string;
  label: string;
  Icon: (props: NavIconProps) => React.ReactNode;
}

const PRIMARY: NavItem[] = [
  { to: '/search', label: 'Search', Icon: SearchIcon },
  { to: '/home', label: 'Home', Icon: HomeIcon },
  { to: '/new', label: 'Explore', Icon: NewIcon },
  { to: '/replay', label: 'Replay', Icon: ({ size = 20, className }) => <span className={className}><BarChart3 size={size - 5} strokeWidth={2} /></span> },
];

const LIBRARY_ICONS: Record<Exclude<LibrarySection, 'playlists'>, NavItem['Icon']> = {
  recent: RecentlyAddedIcon,
  artists: ArtistsIcon,
  albums: AlbumsIcon,
  songs: SongsIcon,
  'made-for-you': MadeForYouIcon,
};

const LIBRARY: NavItem[] = (Object.keys(LIBRARY_ICONS) as (keyof typeof LIBRARY_ICONS)[]).map((section) => ({
  to: `/library/${section}`,
  label: LIBRARY_SECTIONS[section].title,
  Icon: LIBRARY_ICONS[section],
}));

const EXTRA_LIBRARY: NavItem[] = [
  { to: '/local', label: 'Local Music', Icon: ({ size = 20, className }) => <span className={className}><FolderOpen size={size - 5} strokeWidth={1.9} /></span> },
  { to: '/offline', label: 'Offline & Cache', Icon: ({ size = 20, className }) => <span className={className}><HardDrive size={size - 5} strokeWidth={1.9} /></span> },
  { to: '/history', label: 'History', Icon: ({ size = 20, className }) => <span className={className}><Clock size={size - 5} strokeWidth={1.9} /></span> },
  { to: '/spotify', label: 'Spotify', Icon: ({ size = 20, className }) => <span className={className}><SiSpotify size={size - 5} /></span> },
];

const item =
  'group flex h-9 items-center gap-2 mb-0.5 p-1 rounded-nav type-body-reduced text-primary hover:bg-quinary aria-[current=page]:bg-nav-selected';
const icon = 'inline-grid size-6 flex-none place-items-center text-primary group-aria-[current=page]:text-key';
const navLabel = 'min-w-0 truncate';
const sectionHeader = 'mt-4 flex items-center justify-between px-2 py-1 type-callout-emphasized text-secondary';
const list = 'flex flex-col';

function NavList({ items, onNavigate }: { items: NavItem[]; onNavigate: () => void }) {
  return (
    <ul className={list}>
      {items.map(({ to, label, Icon }) => (
        <li key={to}>
          <PrefetchNavLink to={to} className={item} onClick={onNavigate}>
            <Icon size={24} className={icon} />
            <span className={navLabel}>{label}</span>
          </PrefetchNavLink>
        </li>
      ))}
    </ul>
  );
}

function LibraryNav({ onNavigate }: { onNavigate: () => void }) {
  const playlists = useLibraryPlaylists();
  const createPlaylist = useCreateLocalPlaylist();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');

  const submitNew = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const { playlist } = await createPlaylist.mutateAsync({ title: title.trim() });
    setTitle('');
    setCreating(false);
    onNavigate();
    void navigate(`/playlist/${encodeURIComponent(playlist.id)}`);
  };

  return (
    <>
      <h2 className={sectionHeader}><span>Library</span></h2>
      <NavList items={[...LIBRARY, ...EXTRA_LIBRARY]} onNavigate={onNavigate} />
      <h2 className={sectionHeader}>
        <span>Playlists</span>
        <button
          type="button"
          className="grid size-5 place-items-center rounded text-secondary hover:bg-quinary hover:text-primary"
          aria-label="New playlist"
          title="Create Playlist"
          onClick={() => setCreating((v) => !v)}
        >
          <Plus size={14} strokeWidth={2.3} />
        </button>
      </h2>
      {creating && (
        <form onSubmit={submitNew} className="mb-2 flex gap-1.5 px-1">
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            placeholder="Playlist name..."
            className="min-w-0 flex-1 rounded-nav border border-search-border bg-page px-2 py-1 type-callout outline-none focus:border-key"
          />
          <button type="submit" className="rounded-nav bg-key px-2.5 py-1 type-subhead-emphasized text-white" disabled={createPlaylist.isPending}>
            Add
          </button>
        </form>
      )}
      <ul className={list}>
        <li>
          <PrefetchNavLink to="/library/playlists" className={item} onClick={onNavigate}>
            <AllPlaylistsIcon size={24} className={icon} />
            <span className={navLabel}>{LIBRARY_SECTIONS.playlists.title}</span>
          </PrefetchNavLink>
        </li>
        {playlists.data?.map((playlist) => (
          <li key={playlist.id}>
            <PrefetchNavLink to={hrefFor(playlist) ?? '/library/playlists'} className={item} onClick={onNavigate}>
              <span className={icon}>
                <ListMusic size={17} strokeWidth={1.8} />
              </span>
              <span className={navLabel}>{playlist.title}</span>
            </PrefetchNavLink>
          </li>
        ))}
      </ul>
    </>
  );
}

function SpotifyNav({ onNavigate }: { onNavigate: () => void }) {
  const playlists = useSpotifyPlaylists();
  return (
    <>
      <h2 className={sectionHeader}><span>Spotify</span></h2>
      <ul className={list}>
        <li>
          <PrefetchNavLink to="/spotify" end className={item} onClick={onNavigate}>
            <AllPlaylistsIcon size={24} className={icon} />
            <span className={navLabel}>All Spotify Playlists</span>
          </PrefetchNavLink>
        </li>
        {playlists.data?.map((playlist) => (
          <li key={playlist.id}>
            <PrefetchNavLink to={`/spotify/playlist/${encodeURIComponent(playlist.id)}`} className={item} onClick={onNavigate}>
              <span className={icon}>
                <ListMusic size={17} strokeWidth={1.8} />
              </span>
              <span className={navLabel}>{playlist.name}</span>
            </PrefetchNavLink>
          </li>
        ))}
      </ul>
    </>
  );
}

const THEME_CYCLE: ThemeMode[] = ['dark', 'light', 'system'];

export function Sidebar() {
  const drawerOpen = useUi((s) => s.drawerOpen);
  const setDrawerOpen = useUi((s) => s.setDrawerOpen);
  const spotifySignedIn = useSpotifySignedIn();
  const themeMode = useAppSettings((s) => s.themeMode);
  const setSetting = useAppSettings((s) => s.setSetting);
  const pwa = usePwa();
  const close = () => setDrawerOpen(false);

  const cycleTheme = () => {
    const next = THEME_CYCLE[(THEME_CYCLE.indexOf(themeMode) + 1) % THEME_CYCLE.length]!;
    setSetting('themeMode', next);
  };

  return (
    <>
      <nav
        className="absolute inset-y-0 left-0 z-(--z-web-chrome) flex w-(--web-navigation-width) flex-col glass-material max-sm:w-[min(300px,82vw)] max-sm:-translate-x-full max-sm:shadow-glass max-sm:transition-transform max-sm:duration-(--duration-panel) max-sm:ease-panel max-sm:data-[open=true]:translate-none"
        data-open={drawerOpen}
        aria-label="Main"
      >
        <div className="mt-2 ml-2 flex h-18 items-center justify-between px-5 pr-4">
          <PrefetchLink to="/home" className="inline-flex items-center gap-2.5 rounded-[6px]" aria-label="BASA, Home" onClick={close}>
            <LogoMark size={24} />
            <span className="type-[700_20px/24px] tracking-[0.06em]">BASA</span>
          </PrefetchLink>
          <button
            type="button"
            onClick={cycleTheme}
            className="grid size-7 place-items-center rounded-nav text-secondary hover:bg-quinary hover:text-primary"
            title={`Theme: ${themeMode} (click to switch)`}
            aria-label={`Switch theme (current: ${themeMode})`}
          >
            {themeMode === 'dark' ? <Moon size={15} /> : themeMode === 'light' ? <Sun size={15} /> : <Monitor size={15} />}
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-3 pl-5 [scrollbar-width:none]">
          <NavList items={PRIMARY} onNavigate={close} />
          <LibraryNav onNavigate={close} />
          <h2 className={sectionHeader}><span>Studio &amp; Sync</span></h2>
          <ul className={list}>
            <li>
              <PrefetchNavLink to="/equalizer" className={item} onClick={close}>
                <span className={icon}><Sliders size={17} strokeWidth={1.9} /></span>
                <span className={navLabel}>Equalizer &amp; DSP</span>
              </PrefetchNavLink>
            </li>
            <li>
              <PrefetchNavLink to="/sources" className={item} onClick={close}>
                <span className={icon}><Disc3 size={17} strokeWidth={1.9} /></span>
                <span className={navLabel}>Sources &amp; Addons</span>
              </PrefetchNavLink>
            </li>
            <li>
              <PrefetchNavLink to="/spotify" className={item} onClick={close}>
                <span className={icon}><ListMusic size={17} strokeWidth={1.9} /></span>
                <span className={navLabel}>Spotify Importer</span>
              </PrefetchNavLink>
            </li>
            <li>
              <PrefetchNavLink to="/settings/listen-together" className={item} onClick={close}>
                <span className={icon}><Radio size={17} strokeWidth={1.9} /></span>
                <span className={navLabel}>Listen Together</span>
              </PrefetchNavLink>
            </li>
          </ul>
          {spotifySignedIn && <SpotifyNav onNavigate={close} />}
        </div>

        <div className="flex flex-col gap-2 pt-3 pr-3 pb-5 pl-5">
          {pwa.installable && !pwa.installed && (
            <button
              type="button"
              onClick={() => void pwa.promptInstall()}
              className="flex h-8 items-center justify-center gap-2 rounded-nav bg-quinary px-3 type-callout-emphasized text-primary hover:bg-quaternary"
            >
              <Download size={14} />
              <span>Install BASA App</span>
            </button>
          )}
          <AccountButton />
          <div className="flex items-center justify-between pt-0.5">
            <PrefetchNavLink
              to="/debug"
              className="inline-flex items-center gap-1 ps-1 type-callout text-secondary hover:text-primary"
              onClick={close}
            >
              Diagnostics &amp; Nerd Stats
            </PrefetchNavLink>
            <PrefetchNavLink
              to="/settings"
              className="grid size-7 place-items-center rounded-nav text-secondary hover:bg-quinary hover:text-primary aria-[current=page]:bg-quinary aria-[current=page]:text-primary"
              aria-label="Settings"
              title="Settings"
              onClick={close}
            >
              <Settings size={17} strokeWidth={1.9} />
            </PrefetchNavLink>
          </div>
        </div>
      </nav>
      {drawerOpen && <div className="absolute inset-0 z-[calc(var(--z-web-chrome)-1)] hidden bg-scrim max-sm:block" onClick={close} aria-hidden="true" />}
    </>
  );
}
