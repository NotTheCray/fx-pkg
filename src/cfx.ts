export type Os = 'windows' | 'linux';
export type Game = 'fivem' | 'redm';
export const GAME_NAMES: Record<Game, string> = { fivem: 'FiveM', redm: 'RedM' };

export interface Build {
  id: number;
  url: string;
}
export interface BrokenRange {
  from: number;
  to: number;
  reason: string;
}
export interface Catalog {
  recommended: Build;
  latest: Build;
  /** Every build that can be downloaded, newest first. */
  builds: Build[];
  /** Every build number Cfx still lists, oldest first. Used to count how far behind a server is. */
  ids: number[];
  broken: BrokenRange[];
  notes: string[];
}

const VERSIONS = (os: Os) =>
  `https://changelogs-live.fivem.net/api/changelog/versions/${os === 'windows' ? 'win32' : 'linux'}/server`;
const DOWNLOAD_PAGE = 'https://docs.fivem.net/docs/server-download/';
const BROKEN_LIST = 'https://artifacts.jgscripts.com/jsonv2';
const DOWNLOAD_HOSTS = ['cfx-downloads.akamaized.net', 'runtime.fivem.net'];

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function getText(fetcher: Fetch, url: string) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered with ${response.status}`);
  return response.text();
}

export function assertCfxUrl(url: string) {
  const { protocol, host } = new URL(url);
  if (protocol !== 'https:' || !DOWNLOAD_HOSTS.includes(host)) {
    throw new Error(`Refusing to download from ${url}. It is not an official Cfx.re download.`);
  }
}

export async function loadCatalog(os: Os, opts: { sevenZip: boolean; fetcher?: Fetch }): Promise<Catalog> {
  const fetcher = opts.fetcher ?? fetch;
  const [versions, page, broken] = await Promise.allSettled([
    getText(fetcher, VERSIONS(os)).then(parseVersions),
    getText(fetcher, DOWNLOAD_PAGE).then((html) => parseDownloadPage(html, os)),
    loadBroken(fetcher),
  ]);
  if (versions.status === 'rejected') {
    throw new Error(`Could not load the list of builds from Cfx.re (${message(versions.reason)}). Try again later.`);
  }
  const notes: string[] = [];
  if (page.status === 'rejected') notes.push('Could not load older builds, only recommended and latest are available.');
  if (broken.status === 'rejected') notes.push('Could not check for builds that are reported broken.');

  const { recommended, latest, ids } = versions.value;
  const listed = page.status === 'fulfilled' ? page.value : [];
  const byId = new Map<number, Build>();
  // The page only offers .7z on Windows, which older versions of tar cannot unpack.
  for (const b of listed) if (opts.sevenZip || !b.url.endsWith('.7z')) byId.set(b.id, b);
  for (const b of [recommended, latest]) byId.set(b.id, b);

  return {
    recommended,
    latest,
    builds: [...byId.values()].sort((a, b) => b.id - a.id),
    ids: [...new Set([...ids, ...listed.map((b) => b.id), recommended.id, latest.id])].sort((a, b) => a - b),
    broken: broken.status === 'fulfilled' ? broken.value : [],
    notes,
  };
}

export const loadBroken = (fetcher: Fetch = fetch) => getText(fetcher, BROKEN_LIST).then(parseBroken);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function parseVersions(text: string) {
  const data = JSON.parse(text) as Record<string, unknown>;
  const build = (name: string): Build => {
    const id = Number(data[name]);
    const url = data[`${name}_download`];
    if (!Number.isInteger(id) || id <= 0 || typeof url !== 'string') throw new Error(`no ${name} build in the answer`);
    assertCfxUrl(url);
    return { id, url };
  };
  const ids = Object.keys((data.support_policy as object) ?? {}).map(Number).filter(Number.isInteger);
  return { recommended: build('recommended'), latest: build('latest'), ids };
}

export function parseDownloadPage(html: string, os: Os): Build[] {
  const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s)?.[1];
  if (!json) throw new Error('unexpected page');
  const { recommended, latest } = JSON.parse(json).props.pageProps.legacy;
  return [...recommended[os], ...latest[os]].flatMap((entry: { subtitle: string; downloadURL: string }) => {
    const id = Number(entry.subtitle.match(/\d+/)?.[0]);
    assertCfxUrl(entry.downloadURL);
    return id ? [{ id, url: entry.downloadURL }] : [];
  });
}

export function parseBroken(text: string): BrokenRange[] {
  const list = JSON.parse(text).brokenArtifacts as { artifact: string; reason: string }[];
  return list.flatMap(({ artifact, reason }) => {
    const [from, to = from] = String(artifact).split('-').map(Number);
    // The text ends up in the terminal, so control characters have to go.
    const clean = String(reason).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    return from && to ? [{ from, to, reason: clean }] : [];
  });
}

export const brokenReason = (broken: BrokenRange[], id: number) =>
  broken.find((b) => id >= b.from && id <= b.to)?.reason;

/** How many listed builds lie between the two. null when the installed build is too old to tell. */
export function buildsBehind(ids: number[], from: number, to: number): number | null {
  if (from >= to) return 0;
  if (!ids.length || from < ids[0]!) return null;
  return ids.filter((id) => id > from && id <= to).length;
}
