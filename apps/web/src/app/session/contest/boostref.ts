/** Offline Boost book reader. All bytes come from native verified cache. */
import { invoke } from "@ams/api-client";

type Entry = [number, number, number];
type Index = {
  release: string;
  codec: string;
  home: string;
  blocks: string[];
  files: Record<string, Entry>;
  /** Page titles in the insertion order of `files` (absent in older packs). */
  titles?: string[];
};
export type BoostHit = { path: string; label: string; category: string };
export type LibrarySection = { label: string; path: string };
type LibraryRoute = {
  hosts: readonly string[];
  packRoot: string;
  pathPattern?: RegExp;
};
type LibrarySectionRule = {
  root: string;
  depth: number;
  canonicalChapter?: boolean;
};
type LibraryDescriptor = {
  id: string;
  label: string;
  articleLabel: string;
  downloadDefault?: boolean;
  roots: readonly string[];
  home: { kind: "pack" } | { kind: "root-index"; path: string };
  searchRoots: readonly string[];
  routes: readonly LibraryRoute[];
  sectionRules: readonly LibrarySectionRule[];
  sectionLabelPrefixes?: Readonly<Record<string, string>>;
};
export const LIBRARY_REGISTRY: readonly LibraryDescriptor[] = [
  {
    id: "boost",
    label: "Boost",
    articleLabel: "Boost reference article",
    downloadDefault: true,
    roots: ["boost/doc/html/", "boost/libs/", "boost/"],
    home: { kind: "pack" },
    searchRoots: ["boost/doc/html/", "boost/libs/", "boost/"],
    routes: [
      {
        hosts: ["boost.org", "www.boost.org"],
        packRoot: "boost/",
        pathPattern: /^\/(?:doc\/libs\/[^/]+\/)?((?:libs|doc|more|tools)\/.*)$/,
      },
    ],
    sectionRules: [
      { root: "boost/doc/html/", depth: 1, canonicalChapter: true },
      { root: "boost/libs/", depth: 1 },
      { root: "boost/", depth: 1 },
    ],
  },
  {
    id: "json",
    label: "JSON",
    articleLabel: "JSON reference article",
    roots: ["boost/nlohmann/"],
    home: { kind: "root-index", path: "boost/nlohmann/index.html" },
    searchRoots: ["boost/nlohmann/"],
    routes: [{ hosts: ["json.nlohmann.me"], packRoot: "boost/nlohmann/" }],
    sectionRules: [{ root: "boost/nlohmann/", depth: 2 }],
    sectionLabelPrefixes: {
      "features/": "Features",
      "home/": "Home",
      "integration/": "Integration",
    },
  },
];
export type LibraryReference = string;
export type AvailableLibrary = {
  id: LibraryReference;
  label: string;
  articleLabel: string;
  home: string;
  sections: LibrarySection[];
};
let indexPromise: Promise<Index> | null = null;
let searchable: { path: string; label: string; text: string }[] | null = null;
const blocks = new Map<string, Promise<Uint8Array>>();
const decoder = new TextDecoder();
// Decoded blocks are up to 16 MiB each; keep only a few in memory.
const CACHED_BLOCKS = 3;

async function asset(name: string, release: string): Promise<Uint8Array> {
  return new Uint8Array(await invoke<ArrayBuffer>("read_boost_reference_asset", { name, release }));
}
export function loadBoostIndex(): Promise<Index> {
  if (!indexPromise) {
    const pending = invoke<{ release: string | null }>("boost_reference_local_status")
      .then(async (status) => {
        if (!status.release) throw new Error("Boost reference is not installed.");
        const bytes = await asset("index.json", status.release);
        const index = JSON.parse(decoder.decode(bytes)) as Index;
        if (
          index?.codec !== "brotli" ||
          !index.home?.startsWith("boost/") ||
          !Array.isArray(index.blocks) ||
          !index.files ||
          !Object.hasOwn(index.files, index.home)
        )
          throw new Error("The Boost reference index is invalid.");
        return { ...index, release: status.release };
      })
      .catch((error: unknown) => {
        if (indexPromise === pending) indexPromise = null;
        throw error;
      });
    indexPromise = pending;
  }
  return indexPromise;
}
async function block(index: Index, which: number): Promise<Uint8Array> {
  const key = `${index.release}:${which}`;
  const cached = blocks.get(key);
  if (cached) return cached;
  const name = index.blocks[which];
  if (!name) throw new Error("Boost article block is missing.");
  const pending = asset(name, index.release).catch((error: unknown) => {
    if (blocks.get(key) === pending) blocks.delete(key);
    throw error;
  });
  blocks.set(key, pending);
  if (blocks.size > CACHED_BLOCKS) blocks.delete(blocks.keys().next().value!);
  return pending;
}
async function readEntry(index: Index, path: string): Promise<string> {
  const entry = Object.hasOwn(index.files, path) ? index.files[path] : null;
  if (!entry) throw new Error("This page is not in the offline Boost reference.");
  const [which, offset, length] = entry;
  const bytes = await block(index, which);
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 1 ||
    offset + length > bytes.length
  )
    throw new Error("The Boost reference page is incomplete.");
  return decoder.decode(bytes.subarray(offset, offset + length));
}
/** The target of a `<meta http-equiv="refresh">` stub, if it stays in the book. */
function redirectOf(html: string, from: string, library?: LibraryReference): string | null {
  for (const [tag] of html.slice(0, 4096).matchAll(/<meta\b[^>]*>/gi)) {
    if (!/http-equiv\s*=\s*["']?refresh/i.test(tag)) continue;
    const url = /content\s*=\s*["'][^"']*?url\s*=\s*([^"'\s>]+)/i.exec(tag)?.[1];
    return url ? resolveBoostHref(url, from, library) : null;
  }
  return null;
}
/** Read a page, following Boost's redirect stubs. `path` is where it landed. */
export async function readBoostPage(
  path: string,
  library?: LibraryReference
): Promise<{ path: string; html: string }> {
  const index = await loadBoostIndex();
  let html = await readEntry(index, path);
  for (let hop = 0; hop < 3; hop++) {
    const next = redirectOf(html, path, library);
    if (!next || !Object.hasOwn(index.files, next)) break;
    path = next;
    html = await readEntry(index, path);
  }
  return { path, html };
}
export function labelBoost(path: string): string {
  return path
    .replace(/^boost\//, "")
    .replace(/\.html?$/, "")
    .replace(/\//g, " · ");
}
export function getLibraryDescriptor(id: string): LibraryDescriptor | null {
  return LIBRARY_REGISTRY.find((library) => library.id === id) ?? null;
}
export function libraryPageLabel(path: string, libraryId: LibraryReference): string {
  const library = getLibraryDescriptor(libraryId);
  const root = library?.roots
    .filter((candidate) => path.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  return root
    ? path
        .slice(root.length)
        .replace(/\.html?$/, "")
        .replace(/\//g, " · ")
    : path;
}
function descriptorForPath(path: string): LibraryDescriptor | null {
  const specificity = (library: LibraryDescriptor) =>
    Math.max(
      0,
      ...library.roots.filter((root) => path.startsWith(root)).map((root) => root.length)
    );
  return (
    LIBRARY_REGISTRY.filter((library) => specificity(library) > 0).sort(
      (a, b) => specificity(b) - specificity(a)
    )[0] ?? null
  );
}
/** The library that owns a page, from the registry's own roots; null for pages outside it. */
export function libraryForPath(path: string): LibraryReference | null {
  return descriptorForPath(path)?.id ?? null;
}
/** The module (section) a page belongs to, e.g. Boost.Graph's pages, or null on a library home. */
export function moduleOfPath(
  path: string,
  libraryId: LibraryReference
): { key: string; label: string } | null {
  const library = getLibraryDescriptor(libraryId);
  const key = library ? sectionKey(library, path) : null;
  return library && key ? { key, label: sectionLabel(library, key) } : null;
}
function ruleForPath(library: LibraryDescriptor, path: string): LibrarySectionRule | null {
  return (
    library.sectionRules
      .filter((rule) => path.startsWith(rule.root))
      .sort((a, b) => b.root.length - a.root.length)[0] ?? null
  );
}
function sectionKey(library: LibraryDescriptor, path: string): string | null {
  if (descriptorForPath(path)?.id !== library.id) return null;
  const rule = ruleForPath(library, path);
  if (!rule) return null;
  const parts = path.slice(rule.root.length).split("/").slice(0, rule.depth);
  const section = parts
    .map((part) => part.replace(/\.html?$/, ""))
    .filter((part) => part && part !== "index");
  return section.length ? section.join("/") : null;
}
function sectionLabel(library: LibraryDescriptor, key: string): string {
  for (const [prefix, label] of Object.entries(library.sectionLabelPrefixes ?? {})) {
    if (key === prefix.slice(0, -1)) return label;
    if (key.startsWith(prefix)) {
      const detail = key.slice(prefix.length).replace(/_/g, " ");
      return detail ? `${label} · ${detail.replace(/^./, (first) => first.toUpperCase())}` : label;
    }
  }
  return key;
}
function libraryHome(index: Index, library: LibraryDescriptor): string | null {
  if (library.home.kind === "pack") return index.home;
  return Object.hasOwn(index.files, library.home.path) ? library.home.path : null;
}
export function librarySections(index: Index, libraryId: LibraryReference): LibrarySection[] {
  const library = getLibraryDescriptor(libraryId);
  if (!library) return [];
  const paths = Object.keys(index.files);
  const modules = new Map<string, string[]>();
  for (const path of paths) {
    if (path === libraryHome(index, library)) continue;
    const key = sectionKey(library, path);
    if (!key) continue;
    modules.set(key, [...(modules.get(key) ?? []), path]);
  }
  return [...modules].map(([key, pages]) => {
    const rule = ruleForPath(library, pages[0]);
    const canonicalChapter =
      rule?.canonicalChapter && pages.includes(`${rule.root}${key}.html`)
        ? `${rule.root}${key}.html`
        : null;
    return {
      label: sectionLabel(library, key),
      path: canonicalChapter ?? pages.find((path) => path.endsWith("/index.html")) ?? pages[0],
    };
  });
}
export function availableLibraries(index: Index): AvailableLibrary[] {
  return LIBRARY_REGISTRY.flatMap((library) => {
    const home = libraryHome(index, library);
    const sections = librarySections(index, library.id);
    return home && sections.length
      ? [
          {
            id: library.id,
            label: library.label,
            articleLabel: library.articleLabel,
            home,
            sections,
          },
        ]
      : [];
  });
}
export function resolveBoostHref(
  href: string,
  from: string,
  libraryId?: LibraryReference
): string | null {
  const raw = href.trim();
  if (!raw || raw.startsWith("#") || /[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, `https://offline.invalid/${from}`);
  } catch {
    return null;
  }
  if (url.search) return null;
  if (url.port || url.username || url.password) return null;
  let pathname = url.pathname;
  const route = LIBRARY_REGISTRY.flatMap((library) => library.routes).find((candidate) =>
    candidate.hosts.includes(url.hostname)
  );
  if (route && (url.protocol === "https:" || url.protocol === "http:")) {
    const match = route.pathPattern?.exec(pathname);
    if (route.pathPattern && !match) return null;
    const routePath = match?.[1] ?? (pathname.replace(/^\/+/, "") || "index.html");
    pathname = `/${route.packRoot}${routePath}`;
  } else if (url.origin !== "https://offline.invalid") return null;
  let path: string;
  try {
    path = decodeURIComponent(pathname.slice(1));
  } catch {
    return null;
  }
  if (path.endsWith("/")) path += "index.html";
  if (!/\.html?$/.test(path) || path.split("/").some((part) => part === ".." || part === "."))
    return null;
  const targetLibrary = descriptorForPath(path);
  if (!targetLibrary || (libraryId && targetLibrary.id !== libraryId)) return null;
  return path;
}
type SearchPage = { path: string; label: string; text: string };
/** Filter, rank and bound pages for one library, optionally within one module. */
export function rankPages(
  pages: readonly SearchPage[],
  library: LibraryDescriptor,
  query: string,
  limit = 30,
  moduleKey?: string
): BoostHit[] {
  const parts = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!parts.length) return [];
  const hits = pages.filter((page) => {
    if (
      descriptorForPath(page.path)?.id !== library.id ||
      !library.searchRoots.some((root) => page.path.startsWith(root))
    )
      return false;
    const key = sectionKey(library, page.path);
    return (
      key !== null &&
      (moduleKey === undefined || key === moduleKey) &&
      parts.every((part) => page.text.includes(part))
    );
  });
  // Pages whose title names the query come before pages that merely live near it.
  const titled = (label: string) =>
    parts.every((part) => label.toLocaleLowerCase().includes(part)) ? 0 : 1;
  return hits
    .sort((a, b) => titled(a.label) - titled(b.label) || a.label.length - b.label.length)
    .slice(0, limit)
    .map(({ path, label }) => ({
      path,
      label,
      category: sectionLabel(library, sectionKey(library, path) ?? ""),
    }));
}
export async function searchBoost(
  query: string,
  libraryId: LibraryReference,
  limit = 30,
  moduleKey?: string
): Promise<BoostHit[]> {
  const index = await loadBoostIndex();
  const library = getLibraryDescriptor(libraryId);
  if (!library) return [];
  searchable ??= Object.keys(index.files)
    .map((path, at) => {
      const label = index.titles?.[at] || labelBoost(path);
      return { path, label, text: `${label} ${path}`.toLocaleLowerCase() };
    })
    .filter((page) => {
      const descriptor = descriptorForPath(page.path);
      return descriptor?.searchRoots.some((root) => page.path.startsWith(root)) ?? false;
    });
  return rankPages(searchable, library, query, limit, moduleKey);
}
export function clearBoostCache() {
  indexPromise = null;
  searchable = null;
  blocks.clear();
}
export function boostPackSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.round(bytes / (1024 * 1024))} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
