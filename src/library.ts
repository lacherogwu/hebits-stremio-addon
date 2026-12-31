// "Hebits at home": catalog rows and episode lists for the torrents qBittorrent holds.
// IDs: hebits:h:<infohash> for the title, hebits:h:<infohash>:<season>:<episode> for an
// episode. The infohash is used because it is the one identifier qBittorrent always has.
import { type Episode, episodeOf, type FileEntry, resolution, showName, videoFiles } from './parse';

const RES_LABEL: Record<number, string> = { 2160: '4K', 1080: '1080p', 720: '720p', 480: 'SD' };

// The slice of a home-library entry these functions read (kept narrow, like FocusFile in
// focus.ts, rather than importing home.ts's HomeEntry) - size/state/category/pieceLength
// are on that entry but nothing here uses them.
export interface LibraryEntry {
  hash: string;
  name: string;
  imdb?: string;
  progress?: number;
  files: FileEntry[];
}

export interface ParsedHebitsId {
  hash: string;
  season?: number;
  episode?: number;
}

// Cinemeta's meta for a known IMDb id - only the fields metaFor reads off it.
export interface CinemetaExtra {
  poster?: string;
  videos?: (Episode & { title?: string; name?: string; overview?: string; thumbnail?: string; released?: string })[];
  background?: string;
  logo?: string;
  genres?: string[];
  releaseInfo?: string;
  description?: string;
}

export interface CatalogMeta {
  id: string;
  type: string;
  name: string;
  // `undefined` when the entry has neither an IMDb id nor a Hebits id: the poster route
  // would have nothing to serve for it, so no poster url is emitted at all (see
  // addon.ts's posterUrl). Matches SearchCatalogMeta, and JSON.stringify drops the key.
  poster: string | undefined;
  posterShape: 'poster';
  description: string;
}

export interface VideoMeta {
  overview?: string;
  thumbnail?: string;
  id: string;
  title: string;
  season: number;
  episode: number;
  released: string;
}

export interface FullMeta {
  id: string;
  type: string;
  name: string;
  poster: string | undefined;
  posterShape: 'poster';
  background?: string;
  logo?: string;
  genres?: string[];
  releaseInfo?: string;
  description: string;
  imdb_id?: string;
  videos?: VideoMeta[];
}

export const libraryId = (entry: Pick<LibraryEntry, 'hash'>): string => `hebits:h:${entry.hash}`;

export function parseHebitsId(id: string): ParsedHebitsId | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    return null; // a stray `%` is a malformed id, not a server error
  }
  const m = decoded.match(/^hebits:h:([0-9a-f]{40}|[0-9a-f]{64})(?::(\d+):(\d+))?$/i);
  if (!m) return null;
  const [, hash, season, episode] = m;
  if (hash === undefined) return null;
  return { hash: hash.toLowerCase(), season: season ? +season : undefined, episode: episode ? +episode : undefined };
}

export function kindOf(entry: Pick<LibraryEntry, 'files'>): 'series' | 'movie' {
  return videoFiles(entry.files).some((f) => episodeOf(f.path)) ? 'series' : 'movie';
}

export function episodes(entry: Pick<LibraryEntry, 'files'>): Episode[] {
  const seen = new Map<string, Episode>();
  for (const f of videoFiles(entry.files)) {
    const ep = episodeOf(f.path);
    const key = ep && `${ep.season}:${ep.episode}`;
    if (key && !seen.has(key)) seen.set(key, ep);
  }
  return [...seen.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
}

function statusLine(progress: number | undefined): string {
  if (progress === undefined) return '';
  return progress >= 1 ? '▶️ Ready at home' : `⏬ Downloading ${(progress * 100).toFixed(0)}%`;
}

function displayName(entry: Pick<LibraryEntry, 'name'>): string {
  const res = RES_LABEL[resolution(entry.name)];
  return `${showName(entry.name)}${res ? ` (${res})` : ''}`;
}

export function seriesGroups<T extends LibraryEntry>(entries: T[]): T[][] {
  const groups = new Map<string, T[]>();
  const titles = entries
    .filter((e) => kindOf(e) === 'series')
    .map((entry) => {
      const title = showName(entry.name)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
      const year = entry.name.match(/\b(?:19|20)\d{2}\b/)?.[0] ?? '';
      return { entry, key: title ? title + ':' + year : entry.hash };
    });
  // Attach untagged releases only when the title identifies a single known show.
  const known = new Map<string, string | null>();
  for (const { entry, key } of titles) {
    if (entry.imdb) known.set(key, known.has(key) && known.get(key) !== entry.imdb ? null : entry.imdb);
  }
  for (const { entry, key } of titles) {
    const id = entry.imdb || known.get(key) || key;
    const group = groups.get(id) ?? [];
    group.push(entry);
    groups.set(id, group);
  }
  return [...groups.values()].map((group) =>
    group.sort((a, b) => Number(Boolean(b.imdb)) - Number(Boolean(a.imdb)) || a.hash.localeCompare(b.hash)),
  );
}

// Generic over the entry so a caller's richer entry (home.ts's HomeEntry carries the
// hebitsId that addon.ts's posterUrl reads) reaches its own callback with its own type -
// the same shape IdentityResolver.resolve uses.
export function catalogMetas<T extends LibraryEntry>(
  entries: T[],
  type: string,
  { posterUrl }: { posterUrl: (e: T) => string | undefined },
): CatalogMeta[] {
  const rows = type === 'series' ? seriesGroups(entries) : entries.filter((e) => kindOf(e) === type).map((e) => [e]);
  return rows
    .map((group) => {
      const e = group[0]!;
      if (group.length === 1) return e;
      return { ...e, name: showName(e.name), progress: undefined };
    })
    .sort((a, b) => displayName(a).localeCompare(displayName(b)))
    .map((e) => ({
      id: libraryId(e),
      type,
      name: displayName(e),
      poster: posterUrl(e),
      posterShape: 'poster',
      description: [e.name, statusLine(e.progress)].filter(Boolean).join('\n'),
    }));
}

// `extra` is Cinemeta's meta for the IMDb id when known (description, background, ...).
export function metaFor<T extends LibraryEntry>(
  entry: T,
  {
    posterUrl,
    extra,
    group = [entry],
    releaseFor,
  }: {
    releaseFor?: (source: T) => { thumbnail?: string; overview?: string; released?: number };
    group?: T[];
    posterUrl: (e: T) => string | undefined;
    extra?: CinemetaExtra;
  },
): FullMeta {
  const type = kindOf(entry);
  const meta: FullMeta = {
    id: libraryId(entry),
    type,
    name: group.length > 1 ? showName(entry.name) : displayName(entry),
    poster: posterUrl(entry) ?? extra?.poster,
    posterShape: 'poster',
    background: extra?.background,
    logo: extra?.logo,
    genres: extra?.genres,
    releaseInfo: extra?.releaseInfo,
    description: [group.length === 1 && statusLine(entry.progress), extra?.description, group.length === 1 && entry.name]
      .filter(Boolean)
      .join('\n\n'),
    ...(entry.imdb && { imdb_id: entry.imdb }),
  };
  if (type === 'series') {
    const listed = new Map((extra?.videos ?? []).map((v) => [v.season + ':' + v.episode, v]));
    // Fall back to past dates for episodes without a valid air date.
    const base = Date.UTC(2000, 0, 1);
    const sources = new Map<string, T>();
    for (const source of group) {
      for (const ep of episodes(source)) {
        const key = ep.season + ':' + ep.episode;
        if ((sources.get(key)?.progress ?? -1) < (source.progress ?? 0)) sources.set(key, source);
      }
    }
    meta.videos = episodes({ files: group.flatMap((e) => e.files) }).map((ep, i) => {
      const key = ep.season + ':' + ep.episode;
      const info = listed.get(key);
      const source = sources.get(key)!;
      const release = releaseFor?.(source);
      const date = Date.parse(info?.released ?? '');
      const fallback = release?.released ?? base + i * 864e5;
      const thumbnail = info?.thumbnail || release?.thumbnail;
      const overview = info?.overview || release?.overview;
      return {
        id: `${libraryId(source)}:${ep.season}:${ep.episode}`,
        title: info?.title || info?.name || `Episode ${ep.episode}`,
        ...(thumbnail && { thumbnail }),
        ...(overview && { overview }),
        season: ep.season,
        episode: ep.episode,
        released: new Date(Number.isFinite(date) ? date : fallback).toISOString(),
      };
    });
  }
  if (meta.videos && !meta.description) meta.description = `${meta.videos.length} episodes at home`;
  return meta;
}

// Case- and punctuation-insensitive match on the display name and release name.
export function matchesSearch(meta: Pick<CatalogMeta, 'name' | 'description'>, query: string): boolean {
  const norm = (x: string | undefined): string =>
    (x || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  const q = norm(query);
  return Boolean(q) && (norm(meta.name).includes(q) || norm(meta.description).includes(q));
}
