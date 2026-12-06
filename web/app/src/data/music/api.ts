import type { YTMusic, YTNodes } from 'youtubei.js/web';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { apiFetch } from '@/lib/apiClient';
import { isLocalPlaylistBrowseId, LocalPlaylistStore } from '@/lib/localPlaylistStore';
import { isExactArtistMatch, normalizedArtistName } from '@/lib/artistCredits';
import type { Candidate } from '@/playback/queue/builder';
import { getInnertube, getMusicClient, getSignedInnertube } from '@/playback/youtube/innertube';
import { LIBRARY_SECTIONS, LIKED_MUSIC_PLAYLIST, type LibrarySection } from './library';
import {
  mapAlbum,
  mapArtist,
  mapBrowse,
  mapCategories,
  mapHome,
  mapPlaylist,
  mapPlaylistTracks,
  mapSearch,
  mapShelves,
  mapSuggestions,
} from './mappers';
import { ANNA_NAGAR_FIGURES_ITEM, ANNA_NAGAR_FIGURES_TRACK, matchesAnnaNagar } from './promoted';
import type {
  AlbumPage,
  ArtistPage,
  BrowseLink,
  BrowsePage,
  CategoryGroup,
  MusicItem,
  PlaylistPage,
  SearchResults,
  Shelf,
  Suggestions,
  Track,
} from './types';

export interface Paged<T> {
  data: T;
  next: (() => Promise<Paged<T>>) | null;
}

async function orEnd<T>(nextPage: () => Promise<Paged<T>>, empty: T): Promise<Paged<T>> {
  try {
    return await nextPage();
  } catch (error) {
    if (/did not have any content|no continuation/i.test(String(error))) return { data: empty, next: null };
    throw error;
  }
}

function homePage(feed: YTMusic.HomeFeed): Paged<Shelf[]> {
  return {
    data: mapHome(feed),
    next: feed.has_continuation ? () => orEnd(async () => homePage(await feed.getContinuation()), []) : null,
  };
}

export async function fetchHome(): Promise<Paged<Shelf[]>> {
  const yt = await getMusicClient();
  return homePage(await yt.music.getHomeFeed());
}

export async function fetchExplore(): Promise<Shelf[]> {
  const yt = await getMusicClient();
  return mapShelves((await yt.music.getExplore()).sections);
}

export async function fetchCategories(): Promise<CategoryGroup[]> {
  const yt = await getInnertube();
  const response = await yt.actions.execute('/browse', { browseId: 'FEmusic_moods_and_genres', client: 'YTMUSIC' });
  return mapCategories(response.data);
}

export async function fetchSearch(query: string): Promise<SearchResults> {
  const yt = await getMusicClient();
  const results = mapSearch(await yt.music.search(query));
  if (matchesAnnaNagar(query)) {
    const restTop = results.top.filter((i) => i.id !== ANNA_NAGAR_FIGURES_ITEM.id);
    const restSongs = results.songs.filter((i) => i.id !== ANNA_NAGAR_FIGURES_ITEM.id);
    results.top = [ANNA_NAGAR_FIGURES_ITEM, ...restTop];
    results.songs = [ANNA_NAGAR_FIGURES_ITEM, ...restSongs];
  }
  return results;
}

export async function searchSongs(query: string): Promise<Track[]> {
  const yt = await getMusicClient();
  const search = await yt.music.search(query, { type: 'song' });
  const shelf = search.songs ?? search.contents?.find((c) => c.type === 'MusicShelf');
  const tracks = mapPlaylistTracks((shelf as { contents?: readonly unknown[] } | undefined)?.contents ?? []);
  if (matchesAnnaNagar(query)) {
    return [ANNA_NAGAR_FIGURES_TRACK, ...tracks.filter((t) => t.videoId !== ANNA_NAGAR_FIGURES_TRACK.videoId)];
  }
  return tracks;
}

export async function fetchSuggestions(input: string): Promise<Suggestions> {
  const yt = await getInnertube();
  const sugg = mapSuggestions(await yt.music.getSearchSuggestions(input));
  if (matchesAnnaNagar(input) && !sugg.items.some((i) => i.id === ANNA_NAGAR_FIGURES_ITEM.id)) {
    sugg.items.unshift(ANNA_NAGAR_FIGURES_ITEM);
  }
  return sugg;
}

export async function fetchAlbum(id: string): Promise<AlbumPage> {
  const yt = await getMusicClient();
  return mapAlbum(id, await yt.music.getAlbum(id));
}

const ARTIST_TOP_SONGS = 20;

export async function fetchArtist(id: string): Promise<ArtistPage> {
  const yt = await getMusicClient();
  const page = mapArtist(id, await yt.music.getArtist(id));
  const playlistId = page.topSongsSeeAll?.browseId;
  if (playlistId?.startsWith('VL') && page.topSongs.length < ARTIST_TOP_SONGS) {
    try {
      const { page: playlist } = await fetchPlaylist(playlistId);
      if (playlist.tracks.length > page.topSongs.length) page.topSongs = playlist.tracks.slice(0, ARTIST_TOP_SONGS);
    } catch {
      // Keep landing top songs
    }
  }
  return page;
}

function playlistTracks(page: YTMusic.Playlist): Paged<Track[]> {
  return {
    data: mapPlaylistTracks(page.items),
    next: page.has_continuation ? () => orEnd(async () => playlistTracks(await page.getContinuation()), []) : null,
  };
}

export async function fetchPlaylist(id: string): Promise<{ page: PlaylistPage; more: Paged<Track[]>['next'] }> {
  // Handle IndexedDB LocalPlaylistStore playlists (`local:playlist:sp_local_<ts>`)
  if (isLocalPlaylistBrowseId(id)) {
    const local = await LocalPlaylistStore.getPlaylist(id);
    if (!local) throw new Error('Local playlist not found');
    const page: PlaylistPage = {
      id: local.browseId,
      title: local.title,
      subtitle: 'Local Playlist • Saved on Device',
      meta: `${local.tracks.length} songs`,
      description: local.description || null,
      thumbnail: local.artworkUrl || local.tracks[0]?.thumbnail || null,
      artists: [{ name: 'Saved on Device', id: null }],
      explicit: false,
      library: null,
      tracks: local.tracks,
    };
    return { page, more: null };
  }

  // Handle local BASA SQLite playlists seamlessly alongside YouTube Music playlists
  if (id.startsWith('pl-')) {
    const { playlist } = await apiFetch<{
      playlist: {
        id: string;
        title: string;
        description: string;
        artworkUrl: string | null;
        isPinned: boolean;
        tracks: Track[];
      };
    }>(`/api/library/playlists/${encodeURIComponent(id)}`);
    const page: PlaylistPage = {
      id: playlist.id,
      title: playlist.title,
      subtitle: 'Playlist • Your Library',
      meta: `${playlist.tracks.length} songs`,
      description: playlist.description || null,
      thumbnail: playlist.artworkUrl,
      artists: [{ name: 'Your Library', id: null }],
      explicit: false,
      library: null,
      tracks: playlist.tracks,
    };
    return { page, more: null };
  }

  try {
    const yt = await getMusicClient();
    const playlist = await yt.music.getPlaylist(id);
    return { page: mapPlaylist(id, playlist), more: playlistTracks(playlist).next };
  } catch (err) {
    // Fallback for private/unlisted Google OAuth playlists accessed directly from Library
    const rawId = id.replace(/^VL/, '');
    try {
      const [{ tracks }, googleData] = await Promise.all([
        apiFetch<{ playlistId: string; tracks: Track[] }>(`/api/integrations/google/playlists/${encodeURIComponent(rawId)}/tracks`),
        apiFetch<{ playlists?: { id: string; title: string; description?: string; artworkUrl: string | null }[] }>('/api/integrations/google/library').catch(
          () => ({ playlists: [] }),
        ),
      ]);
      const info = googleData.playlists?.find((p) => p.id === rawId);
      const page: PlaylistPage = {
        id,
        title: info?.title || 'YouTube Playlist',
        subtitle: 'YouTube Music • Connected Account',
        meta: `${tracks.length} songs`,
        description: info?.description || null,
        thumbnail: info?.artworkUrl || tracks[0]?.thumbnail || null,
        artists: [{ name: 'YouTube Music', id: null }],
        explicit: false,
        library: null,
        tracks,
      };
      return { page, more: null };
    } catch {
      throw err;
    }
  }
}

export async function fetchBrowse({ browseId, params }: BrowseLink): Promise<BrowsePage> {
  const yt = await getMusicClient();
  const { YTNodes } = await import('youtubei.js/web');
  const response = await yt.actions.execute('/browse', {
    browseId,
    ...(params && { params }),
    client: 'YTMUSIC',
    parse: true,
  });
  const memo = response.contents_memo;
  const sections = [
    ...(memo?.getType(YTNodes.Grid) ?? []),
    ...(memo?.getType(YTNodes.MusicCarouselShelf) ?? []),
    ...(memo?.getType(YTNodes.MusicShelf) ?? []),
    ...(memo?.getType(YTNodes.MusicPlaylistShelf) ?? []),
  ];
  const header = memo?.getType(YTNodes.MusicHeader)?.[0] ?? (response.header as unknown);
  return mapBrowse({ header, sections }, '');
}

type Raw = Record<string, unknown>;

function collect(root: unknown, key: string, out: Raw[] = []): Raw[] {
  if (Array.isArray(root)) for (const item of root) collect(item, key, out);
  else if (root && typeof root === 'object') {
    for (const [k, v] of Object.entries(root)) {
      if (k === key && v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Raw);
      else collect(v, key, out);
    }
  }
  return out;
}

function runsText(node: unknown): string {
  const n = node as { runs?: { text?: string }[]; simpleText?: string } | undefined;
  return n?.runs?.map((r) => r.text ?? '').join('') ?? n?.simpleText ?? '';
}

function ytSignedInViaExtension(): boolean {
  return ytAuthSnapshot().signedIn;
}

/**
 * Fetches library section: uses signed-in YTM when browser extension session exists,
 * merged/backed by BASA's SQLite Library & Replay history so everything works standalone.
 */
export async function fetchLibrary(section: LibrarySection): Promise<Paged<BrowsePage>> {
  const title = LIBRARY_SECTIONS[section].title;
  if (ytSignedInViaExtension()) {
    const yt = await getSignedInnertube();
    const { YTNodes } = await import('youtubei.js/web');
    const { browseId } = LIBRARY_SECTIONS[section];
    const response = await yt.actions.execute('/browse', { browseId, client: 'YTMUSIC', parse: true });
    const memo = response.contents_memo;
    const grids = memo?.getType(YTNodes.Grid) ?? [];
    const lists = [...(memo?.getType(YTNodes.MusicShelf) ?? []), ...(memo?.getType(YTNodes.MusicPlaylistShelf) ?? [])];
    const carousels = memo?.getType(YTNodes.MusicCarouselShelf) ?? [];
    const page = mapBrowse({ sections: [...grids, ...lists, ...carousels] }, title);
    const token = (grids[0]?.continuation ?? (lists.length === 1 ? lists[0]?.continuation : null)) || null;
    return { data: { ...page, title }, next: token ? () => orEnd(() => libraryContinuation(token, title), emptyPage(title)) : null };
  }

  // Standalone SQLite + Google OAuth Library fallback
  if (section === 'songs') {
    const { tracks } = await apiFetch<{ tracks: Track[] }>('/api/library/likes');
    return { data: { title, shelves: [], grid: [], tracks }, next: null };
  }
  if (section === 'recent') {
    const { items } = await apiFetch<{
      items: { videoId: string; title: string; artist: string; album: string | null; artworkUrl: string | null; durationMs: number }[];
    }>('/api/replay/history?limit=60');
    const tracks: Track[] = items.map((h) => ({
      videoId: h.videoId,
      title: h.title,
      artists: [{ name: h.artist, id: null }],
      album: h.album ? { name: h.album, id: null } : null,
      durationSec: h.durationMs > 0 ? Math.round(h.durationMs / 1000) : null,
      explicit: false,
      thumbnail: h.artworkUrl,
      index: null,
      plays: null,
    }));
    return { data: { title, shelves: [], grid: [], tracks }, next: null };
  }
  if (section === 'playlists') {
    const [{ playlists }, googleData, deviceSaved] = await Promise.all([
      apiFetch<{
        playlists: {
          id: string;
          title: string;
          artworkUrl: string | null;
          trackCount: number;
          sourceType?: string;
          externalId?: string | null;
        }[];
      }>('/api/library/playlists'),
      apiFetch<{
        playlists?: { id: string; browseId?: string; title: string; artworkUrl: string | null; trackCount: number }[];
      }>('/api/integrations/google/library').catch(() => ({ playlists: [] })),
      LocalPlaylistStore.listPlaylists().catch(() => []),
    ]);
    const importedYoutubeIds = new Set(
      playlists
        .filter((p) => p.sourceType === 'youtube' && p.externalId)
        .map((p) => p.externalId!),
    );
    const localDbItems: MusicItem[] = playlists.map((p) => ({
      id: p.id,
      kind: 'playlist',
      title: p.title,
      artists: [],
      album: null,
      durationSec: null,
      explicit: false,
      thumbnail: p.artworkUrl,
      wide: false,
      subtitle:
        p.sourceType === 'spotify'
          ? `Spotify · ${p.trackCount ?? 0} songs`
          : p.sourceType === 'youtube'
            ? `YouTube · ${p.trackCount ?? 0} songs`
            : `${p.trackCount ?? 0} songs`,
    }));
    const deviceLocalItems: MusicItem[] = deviceSaved.map((p) => ({
      id: p.browseId,
      kind: 'playlist',
      title: p.title,
      artists: [],
      album: null,
      durationSec: null,
      explicit: false,
      thumbnail: p.artworkUrl,
      wide: false,
      subtitle: `Local Device · ${p.tracks.length} songs`,
    }));
    const googleItems: MusicItem[] = (googleData.playlists || [])
      .filter((g) => !importedYoutubeIds.has(g.id))
      .map((p) => ({
        id: p.browseId || `VL${p.id}`,
        kind: 'playlist',
        title: p.title,
        artists: [],
        album: null,
        durationSec: null,
        explicit: false,
        thumbnail: p.artworkUrl,
        wide: false,
        subtitle: `YouTube Account · ${p.trackCount ?? 0} songs`,
      }));
    return { data: { title, shelves: [], grid: [...deviceLocalItems, ...localDbItems, ...googleItems], tracks: [] }, next: null };
  }
  if (section === 'albums') {
    const { items } = await apiFetch<{ items: MusicItem[] }>('/api/library/collections');
    return { data: { title, shelves: [], grid: items.filter((i) => i.kind === 'album'), tracks: [] }, next: null };
  }
  return { data: emptyPage(title), next: null };
}

const emptyPage = (title: string): BrowsePage => ({ title, shelves: [], grid: [], tracks: [] });

async function libraryContinuation(token: string, title: string): Promise<Paged<BrowsePage>> {
  const yt = await getSignedInnertube();
  const response = await yt.actions.execute('/browse', { continuation: token, client: 'YTMUSIC', parse: true });
  const contents = response.continuation_contents as unknown as
    | { type: string; items?: unknown[]; contents?: unknown[]; continuation?: string | null }
    | undefined;
  const section =
    contents?.type === 'GridContinuation'
      ? { type: 'Grid', items: contents.items ?? [] }
      : { type: 'MusicShelf', contents: contents?.contents ?? [] };
  const next = contents?.continuation || null;
  return {
    data: mapBrowse({ sections: [section] }, title),
    next: next ? () => orEnd(() => libraryContinuation(next, title), emptyPage(title)) : null,
  };
}

export async function fetchLibraryPlaylists(): Promise<MusicItem[]> {
  if (ytSignedInViaExtension()) {
    const { data } = await fetchLibrary('playlists');
    return data.grid.filter((item) => item.kind === 'playlist');
  }
  const { data } = await fetchLibrary('playlists');
  return data.grid;
}

export type LikeStatus = 'LIKE' | 'DISLIKE' | 'INDIFFERENT';

export async function fetchLikeStatus(videoId: string): Promise<LikeStatus> {
  if (ytSignedInViaExtension()) {
    const yt = await getSignedInnertube();
    const response = await yt.actions.execute('/next', { videoId, client: 'YTMUSIC' });
    const button = collect((response.data as Raw).playerOverlays, 'likeButtonRenderer')[0];
    const status = button?.likeStatus;
    if (status === 'LIKE' || status === 'DISLIKE') return status;
  }
  const { likedIds } = await apiFetch<{ likedIds: string[] }>('/api/library/likes');
  return likedIds.includes(videoId) ? 'LIKE' : 'INDIFFERENT';
}

export async function setTrackLiked(videoId: string, liked: boolean, track?: Track): Promise<void> {
  await apiFetch('/api/library/likes', {
    method: 'POST',
    body: JSON.stringify({ videoId, liked, track }),
  });
  if (ytSignedInViaExtension()) {
    const yt = await getSignedInnertube();
    await yt.actions.execute(liked ? '/like/like' : '/like/removelike', { target: { videoId }, client: 'YTMUSIC' }).catch(() => {});
  }
}

export async function setListSaved(playlistId: string, saved: boolean, kind: 'album' | 'playlist' = 'playlist', item?: MusicItem): Promise<void> {
  await apiFetch('/api/library/collections', {
    method: 'POST',
    body: JSON.stringify({ collectionId: playlistId, saved, kind, item }),
  });
  if (ytSignedInViaExtension()) {
    const yt = await getSignedInnertube();
    await yt.actions.execute(saved ? '/like/like' : '/like/removelike', { target: { playlistId }, client: 'YTMUSIC' }).catch(() => {});
  }
}

export interface PlaylistOption {
  playlistId: string;
  title: string;
}

export async function fetchPlaylistOptions(videoId: string): Promise<PlaylistOption[]> {
  const local = await apiFetch<{ playlists: { id: string; title: string }[] }>('/api/library/playlists')
    .then((r) => r.playlists.map((p) => ({ playlistId: p.id, title: p.title })))
    .catch(() => []);
  if (!ytSignedInViaExtension()) return local;
  try {
    const yt = await getSignedInnertube();
    const response = await yt.actions.execute('/playlist/get_add_to_playlist', { videoIds: [videoId], client: 'YTMUSIC' });
    const ytOpts = collect(response.data, 'playlistAddToOptionRenderer')
      .map((option) => ({
        playlistId: typeof option.playlistId === 'string' ? option.playlistId : '',
        title: runsText(option.title),
      }))
      .filter((option) => option.playlistId && option.playlistId !== LIKED_MUSIC_PLAYLIST && option.title);
    return [...local, ...ytOpts];
  } catch {
    return local;
  }
}

export async function addToPlaylist(playlistId: string, videoId: string, track?: Track): Promise<void> {
  if (playlistId.startsWith('pl-') || !ytSignedInViaExtension()) {
    await apiFetch(`/api/library/playlists/${encodeURIComponent(playlistId)}/tracks`, {
      method: 'POST',
      body: JSON.stringify({ track: track || { videoId, title: videoId } }),
    });
    return;
  }
  const yt = await getSignedInnertube();
  await yt.actions.execute('/browse/edit_playlist', {
    playlistId: playlistId.replace(/^VL/, ''),
    actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId, dedupeOption: 'DEDUPE_OPTION_SKIP' }],
    client: 'YTMUSIC',
  });
}

export async function createPlaylist(title: string, videoIds: string[], description = '', tracks?: Track[]): Promise<string> {
  if (ytSignedInViaExtension() && videoIds.length > 0 && !tracks) {
    const yt = await getSignedInnertube();
    const response = await yt.actions.execute('/playlist/create', {
      title,
      description,
      privacyStatus: 'PRIVATE',
      videoIds,
      client: 'YTMUSIC',
    });
    const id = (response.data as { playlistId?: string } | undefined)?.playlistId;
    if (id) return id;
  }
  const created = await apiFetch<{ playlist: { id: string } }>('/api/library/playlists', {
    method: 'POST',
    body: JSON.stringify({
      title,
      description,
      tracks: tracks || videoIds.map((videoId) => ({ videoId, title: videoId })),
    }),
  });
  return created.playlist.id;
}

function isMusicVideo(item: YTNodes.PlaylistPanelVideo): boolean {
  const type = (item.endpoint?.payload as { watchEndpointMusicSupportedConfigs?: { watchEndpointMusicConfig?: { musicVideoType?: string } } } | undefined)
    ?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
  return type !== undefined ? type !== 'MUSIC_VIDEO_TYPE_ATV' : !item.album;
}

export async function fetchRadio(videoId: string): Promise<Candidate[]> {
  const yt = await getMusicClient();
  const panel = await yt.music.getUpNext(videoId, true);
  return (panel.contents as unknown as Raw[]).map(panelCandidate).filter((c): c is Candidate => c !== null);
}

function panelCuts(raw: Raw): YTNodes.PlaylistPanelVideo[] {
  const cuts = (raw.type === 'PlaylistPanelVideoWrapper'
    ? [raw.primary, ...((raw.counterpart as unknown[] | undefined) ?? [])]
    : [raw]) as (YTNodes.PlaylistPanelVideo | null | undefined)[];
  return cuts.filter((c): c is YTNodes.PlaylistPanelVideo => c?.type === 'PlaylistPanelVideo');
}

function panelCandidate(raw: Raw): Candidate | null {
  const panelVideos = panelCuts(raw);
  const item = panelVideos.find((c) => !isMusicVideo(c)) ?? panelVideos[0];
  if (!item?.video_id) return null;
  const thumbs = [...(item.thumbnail ?? [])].sort((a, b) => b.width - a.width);
  return {
    track: {
      videoId: item.video_id,
      title: item.title?.toString() ?? '',
      artists: (item.artists ?? []).map((a) => ({ name: a.name, id: a.channel_id ?? null })),
      album: item.album ? { name: item.album.name, id: item.album.id ?? null } : null,
      durationSec: item.duration?.seconds || null,
      explicit: (item.badges ?? []).some((b) => /explicit/i.test(JSON.stringify(b))),
      thumbnail: thumbs[0]?.url ?? null,
      index: null,
      plays: null,
    },
    isVideo: isMusicVideo(item),
  };
}

export async function fetchTrackLinks(videoId: string): Promise<Track | null> {
  const yt = await getMusicClient();
  const panel = await yt.music.getUpNext(videoId, false);
  const row = (panel.contents as unknown as Raw[]).find((raw) => panelCuts(raw).some((cut) => cut.video_id === videoId));
  return (row && panelCandidate(row)?.track) ?? null;
}

export async function findArtistPageId(name: string): Promise<string | null> {
  if (!normalizedArtistName(name)) return null;
  const results = await fetchSearch(name);
  return [...results.top, ...results.artists].find((item) => item.kind === 'artist' && isExactArtistMatch(item.title, name))?.id ?? null;
}
