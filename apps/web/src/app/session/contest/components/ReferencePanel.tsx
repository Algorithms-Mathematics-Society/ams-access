"use client";

/**
 * The C++ reference, full screen, from the book packed into the app.
 *
 * Rendered into a shadow root rather than an iframe. The pages carry their
 * own stylesheet and would otherwise fight the app's, and an iframe would
 * have meant arguing with `frame-src 'self'` for no gain. A shadow root gives
 * the same style isolation and still lets us catch clicks.
 *
 * Every link is intercepted. Pages in the book link to the live site with
 * absolute URLs, so an internal link is recognised and loaded from the
 * archive; anything else -- godbolt, Stack Overflow, Wikipedia, all of which
 * the book links to -- is refused and says so. A candidate in a locked-down
 * exam who clicks a link must not be left looking at a dead page wondering
 * whether the app broke.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, ChevronRight, CornerUpLeft, Download, Search, X } from "lucide-react";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HOME_PAGE, type Hit, labelOf, readPage, resolveHref, search } from "../cppref";
import {
  boostPackSize,
  clearBoostCache,
  libraryForPath,
  libraryPageLabel,
  moduleOfPath,
  loadBoostIndex,
  availableLibraries,
  LIBRARY_REGISTRY,
  readBoostPage,
  resolveBoostHref,
  searchBoost,
  type AvailableLibrary,
  type LibraryReference,
} from "../boostref";
import { invoke } from "@ams/api-client";
import { resolveApiBase } from "@/lib/api-base";
import { copyFromReference } from "../clipboard-provenance";
import { referenceContent } from "../reference-content";
import { useTheme } from "@/lib/theme";
import { acquireOrdinaryEscape, windowOverRoom } from "../escape-ownership";

const ASSET_BASE = "/cppref/assets";

/**
 * Dark mode for a stylesheet written in 2011 for a white page.
 *
 * The book hardcodes its palette -- `background: white`, `color: black`, and
 * for links `color: black !important` -- so nothing here can be done by
 * inheriting the app's variables alone; the overrides have to be as loud as
 * what they are overriding. Colours come from the app's custom properties,
 * which cross into the shadow root, so this follows the theme toggle rather
 * than guessing from `prefers-color-scheme`.
 *
 * Surfaces fall into three groups: page containers go transparent and let the
 * app's background show; code, tables and callouts get a faint lift so they
 * stay distinguishable; menus and dropdowns must stay *opaque*, because they
 * float over text and a transparent one is unreadable.
 */
const THEME_CSS = `
/* Reading column. The book's own layout is a fixed-width 2011 page; here the
   article is centred at a comfortable measure and clipped to its box, so
   nothing in it can be positioned over the panel's toolbar. */
.cppref-page {
  color: var(--color-text-primary);
  position: relative;
  contain: layout paint;
  max-width: 110ch;
  margin-inline: auto;
  padding-block: var(--spacing-4) var(--spacing-8);
  line-height: 1.6;
  overflow-wrap: break-word;
}
.cppref-page #cpp-content-base,
.cppref-page #content {
  width: auto !important;
  max-width: none !important;
  margin: 0 !important;
  padding: 0 !important;
  float: none !important;
}
.cppref-page p, .cppref-page li { max-width: 90ch; }
.cppref-page img { max-width: 100%; height: auto; }
.cppref-page pre {
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: thin;
  line-height: 1.4;
}
.cppref-page table { max-width: 100%; }

.cppref-page[data-theme="dark"] #content,
.cppref-page[data-theme="dark"] div#content,
.cppref-page[data-theme="dark"] div#cpp-content-base,
.cppref-page[data-theme="dark"] div#cpp-footer-base,
.cppref-page[data-theme="dark"] .printfooter,
.cppref-page[data-theme="dark"] .catlinks,
.cppref-page[data-theme="dark"] #footer,
.cppref-page[data-theme="dark"] div#footer ul li,
.cppref-page[data-theme="dark"] div#cpp-head-first-base,
.cppref-page[data-theme="dark"] div#cpp-head-second-base,
.cppref-page[data-theme="dark"] div#cpp-head-personal ul,
.cppref-page[data-theme="dark"] h1,
.cppref-page[data-theme="dark"] h2,
.cppref-page[data-theme="dark"] h3,
.cppref-page[data-theme="dark"] h4,
.cppref-page[data-theme="dark"] h5,
.cppref-page[data-theme="dark"] h6 {
  background: transparent !important;
  color: var(--color-text-primary) !important;
}

/* Floating things keep a solid surface or they are unreadable over text. */
.cppref-page[data-theme="dark"] .t-navbar-menu > div,
.cppref-page[data-theme="dark"] .t-tr-dropdown > div > div,
.cppref-page[data-theme="dark"] div.vectorMenu ul,
.cppref-page[data-theme="dark"] .os-suggest,
.cppref-page[data-theme="dark"] .os-suggest-result,
.cppref-page[data-theme="dark"] .os-suggest-result-hl,
.cppref-page[data-theme="dark"] div#simpleSearch {
  background: var(--color-background-popover, var(--color-background-card)) !important;
  color: var(--color-text-primary) !important;
  border-color: var(--color-border) !important;
}

/* Code, tables and callouts: lifted a little, not white. */
.cppref-page[data-theme="dark"] pre,
.cppref-page[data-theme="dark"] code,
.cppref-page[data-theme="dark"] .mw-code,
.cppref-page[data-theme="dark"] div.mw-geshi,
.cppref-page[data-theme="dark"] #toc,
.cppref-page[data-theme="dark"] .toc,
.cppref-page[data-theme="dark"] .toccolours,
.cppref-page[data-theme="dark"] div.thumbinner,
.cppref-page[data-theme="dark"] table.wikitable,
.cppref-page[data-theme="dark"] table.wikitable > * > tr > th,
.cppref-page[data-theme="dark"] .mw-datatable td,
.cppref-page[data-theme="dark"] table.fmbox,
.cppref-page[data-theme="dark"] table.fmbox-system,
.cppref-page[data-theme="dark"] table.ombox,
.cppref-page[data-theme="dark"] table.cmbox-style,
.cppref-page[data-theme="dark"] .messagebox,
.cppref-page[data-theme="dark"] .errorbox,
.cppref-page[data-theme="dark"] .warningbox,
.cppref-page[data-theme="dark"] .successbox {
  background: color-mix(in srgb, var(--color-text-primary) 6%, transparent) !important;
  color: var(--color-text-primary) !important;
  border-color: var(--color-border) !important;
}

/* The front page is a table, not an article: different containers, same
   assumption of #fafafa panels hairlined in silver. */
.cppref-page[data-theme="dark"] .mainpagetable tr.row td,
.cppref-page[data-theme="dark"] .mainpagetable tr.rowtop td {
  background: color-mix(in srgb, var(--color-text-primary) 6%, transparent) !important;
  color: var(--color-text-primary) !important;
  border-color: var(--color-border) !important;
}

.cppref-page[data-theme="dark"] table,
.cppref-page[data-theme="dark"] th,
.cppref-page[data-theme="dark"] td,
.cppref-page[data-theme="dark"] hr {
  border-color: var(--color-border) !important;
}

/* The book forces links black with !important: invisible on a dark page and
   indistinguishable from text on a light one. Declared last and just as
   loudly, in blue -- purple is this product's chrome, and a link in body text
   is content. */
.cppref-page a,
.cppref-page a.external,
.cppref-page a.stub,
.cppref-page a:visited {
  color: var(--color-reference-link) !important;
}
.cppref-page a.new,
.cppref-page a[href*="redlink"] {
  color: var(--color-error) !important;
}
/* Colour alone does not carry "this is a link" for every reader, and these
   pages are read under time pressure. */
.cppref-page a { text-decoration: underline; text-underline-offset: 0.15em; }
.cppref-page a:hover { text-decoration-thickness: 2px; }
/* Navigation and headings link to themselves; underlining those turns a
   contents list into a wall of rules. */
.cppref-page .t-navbar a,
.cppref-page .t-nv a,
.cppref-page #toc a,
.cppref-page .toc a,
.cppref-page h1 a,
.cppref-page h2 a,
.cppref-page h3 a,
.cppref-page h4 a {
  text-decoration: none;
}

/* The book's version marks are dark green, which is too dim on a dark page. */
.cppref-page[data-theme="dark"] .t-mark,
.cppref-page[data-theme="dark"] .t-mark-rev,
.cppref-page[data-theme="dark"] .t-since,
.cppref-page[data-theme="dark"] [class*="t-since-"],
.cppref-page[data-theme="dark"] [class*="t-until-"] {
  color: var(--color-success) !important;
}

/* Diagrams and formula images are black ink on transparent. */
.cppref-page[data-theme="dark"] img[src*="/math/"],
.cppref-page[data-theme="dark"] img.mwe-math-fallback-image-inline {
  filter: invert(1) hue-rotate(180deg);
}
`;
const STYLESHEETS = [
  `${ASSET_BASE}/reference/common/ext.css`,
  `${ASSET_BASE}/reference/common/site_modules.css`,
];

/** Bold the part of a result's name the candidate typed. */
function highlight(label: string, query: string) {
  const needle = query
    .trim()
    .toLowerCase()
    .replace(/^std::/, "")
    .split(/::|\s+|\/|\./)
    .pop();
  const at = needle ? label.toLowerCase().lastIndexOf(needle) : -1;
  if (!needle || at < 0) return label;
  return (
    <>
      {label.slice(0, at)}
      <mark
        style={{
          background: "none",
          color: "inherit",
          fontWeight: 700,
          textDecoration: "underline",
        }}
      >
        {label.slice(at, at + needle.length)}
      </mark>
      {label.slice(at + needle.length)}
    </>
  );
}

type Status = { kind: "idle" } | { kind: "loading" } | { kind: "error"; message: string };

export const ReferencePanel = memo(function ReferencePanel({
  onClose,
  hidden = false,
}: {
  onClose: () => void;
  /** Mounted but not on screen. The panel is kept alive across trips to the
   *  editor so a search, a page and a scroll position survive: closing it
   *  used to unmount it, and every lookup started again from the home page.
   *  While hidden it must behave as if it were not there, so the global key
   *  handler and the focus grab below are both gated on this. */
  hidden?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);
  // Whose style sheets the shadow root holds now.
  const styledFor = useRef<"cpp" | "library" | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const selectedHitRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const escapeRef = useRef({ query: "", onClose });

  const [path, setPath] = useState(HOME_PAGE);
  const [book, setBook] = useState<"cpp" | LibraryReference>("cpp");
  const [libraries, setLibraries] = useState<AvailableLibrary[]>([]);
  // Download size of a published pack that is missing or newer than this device's.
  const [boostOffer, setBoostOffer] = useState<number | null>(null);
  const [boostDownloading, setBoostDownloading] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const [searchError, setSearchError] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [cursor, setCursor] = useState(0);
  const [blocked, setBlocked] = useState<string | null>(null);
  // Search defaults to the module on screen; "all" widens it to the whole library.
  const [scope, setScope] = useState<"module" | "all">("module");
  const { theme } = useTheme();
  // For a page that arrives after the theme was changed.
  const themeRef = useRef(theme);
  const selectedLibrary = libraries.find((library) => library.id === book);
  const libraryHomePath = selectedLibrary?.home ?? null;
  const showingLibraryIndex = libraryHomePath !== null && path === libraryHomePath;

  const moduleScope = book === "cpp" ? null : moduleOfPath(path, book);
  const searchModule = scope === "module" ? (moduleScope?.key ?? undefined) : undefined;
  const go = useCallback((next: string, remember = true) => {
    // The selector follows the page: the owning library comes from the registry's roots.
    const owner = libraryForPath(next) ?? "cpp";
    setBook(owner);
    setPath((current) => {
      if (remember && current !== next) setHistory((past) => [...past, current]);
      return next;
    });
    setQuery("");
    setHits([]);
    setCursor(0);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  const back = useCallback(() => {
    scrollRef.current?.focus({ preventScroll: true });
    setHistory((past) => {
      if (past.length === 0) return past;
      const previous = past[past.length - 1];
      setBook(libraryForPath(previous) ?? "cpp");
      setPath(previous);
      return past.slice(0, -1);
    });
  }, []);

  // Render articles into the shadow root and library indexes from verified metadata.
  useEffect(() => {
    let cancelled = false;
    const open = async () => {
      setStatus({ kind: "loading" });
      try {
        if (book !== "cpp") {
          const index = await loadBoostIndex();
          if (cancelled) return;
          if (path === selectedLibrary?.home) {
            shadowRef.current?.querySelector(".cppref-page")?.replaceChildren();
            setStatus({ kind: "idle" });
            scrollRef.current?.scrollTo({ top: 0 });
            return;
          }
        }
        const { path: landed, html } =
          book === "cpp" ? await readPage(path) : await readBoostPage(path, book);
        if (cancelled) return;
        // A redirect stub landed elsewhere; relative links need the real path.
        if (landed !== path) {
          setPath(landed);
          return;
        }
        const host = hostRef.current;
        if (!host) return;
        shadowRef.current ??= host.attachShadow({ mode: "open" });
        const kind = book === "cpp" ? "cpp" : "library";
        const links =
          kind === "cpp"
            ? STYLESHEETS.map((href) => `<link rel="stylesheet" href="${href}">`).join("")
            : "";
        // THEME_CSS comes after the book's own sheets so that, at equal
        // specificity, ours is the one that wins.
        if (styledFor.current !== kind) {
          shadowRef.current.innerHTML =
            `${links}<style>${THEME_CSS}</style>` +
            `<div class="cppref-page" data-theme="${themeRef.current}"></div>`;
          styledFor.current = kind;
        }
        shadowRef.current.querySelector(".cppref-page")!.innerHTML = referenceContent(html, path);
        setStatus({ kind: "idle" });
        scrollRef.current?.scrollTo({ top: 0 });
      } catch (error: unknown) {
        if (!cancelled) {
          setStatus({
            kind: "error",
            message: error instanceof Error ? error.message : "could not open that page",
          });
        }
      }
    };
    void open();
    return () => {
      cancelled = true;
    };
    // The theme must not refetch and re-scroll the page: a page that is there
    // is re-labelled by the effect below, a new one takes `themeRef`.
  }, [path, reload, book, selectedLibrary?.home]);

  useEffect(() => {
    themeRef.current = theme;
    shadowRef.current?.querySelector(".cppref-page")?.setAttribute("data-theme", theme);
  }, [theme]);

  // One handler for all 33,019 internal links, and every external one.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onActivate = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
      const anchor = event
        .composedPath()
        .find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
      if (!anchor) return;
      event.preventDefault();
      // Anchors have no href: middle-click, context menus, downloads and
      // default browser navigation cannot escape this controlled handler.
      if (event.type === "auxclick") return;
      const href = anchor.getAttribute("data-cppref-href") ?? "";
      if (href.startsWith("#")) {
        try {
          shadowRef.current?.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
        } catch {
          /* Ignore malformed fragment identifiers. */
        }
        return;
      }
      // Try the current library first, then any other one that owns the destination.
      const target =
        (book === "cpp" ? resolveHref(href, path) : resolveBoostHref(href, path, book)) ??
        (book === "cpp" ? null : resolveHref(href, path)) ??
        (book === "cpp" ? resolveBoostHref(href, path) : null);
      const owner = target ? (libraryForPath(target) ?? "cpp") : null;
      if (target && (owner === "cpp" || owner === book || libraries.some((l) => l.id === owner))) {
        setBlocked(null);
        go(target);
      } else {
        setBlocked(anchor.textContent?.trim() || href);
      }
    };
    host.addEventListener("click", onActivate);
    host.addEventListener("auxclick", onActivate);
    host.addEventListener("keydown", onActivate);
    return () => {
      host.removeEventListener("click", onActivate);
      host.removeEventListener("auxclick", onActivate);
      host.removeEventListener("keydown", onActivate);
    };
  }, [go, path, book, libraries]);

  useEffect(() => {
    setSearchError("");
    if (!query.trim()) {
      setHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void (book === "cpp" ? search(query) : searchBoost(query, book, 30, searchModule))
        .then((found) => {
          if (!cancelled) {
            setHits(found);
            setCursor(0);
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setHits([]);
            setSearchError(
              error instanceof Error ? error.message : "Reference search is unavailable."
            );
          }
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, book, searchModule]);

  // The C++ home page would only repeat the C++ button beside it.
  const crumb = useMemo(
    () =>
      book === "cpp"
        ? path === HOME_PAGE
          ? ""
          : labelOf(path)
        : showingLibraryIndex
          ? ""
          : `${selectedLibrary?.label ?? "Reference"} · ${libraryPageLabel(path, book)}`,
    [path, book, showingLibraryIndex, selectedLibrary?.label]
  );

  useEffect(() => {
    void invoke<{ installed: boolean }>("boost_reference_local_status")
      .then(async (local) => {
        if (local.installed) {
          void loadBoostIndex()
            .then((index) => {
              setLibraries(availableLibraries(index));
            })
            .catch(() => setLibraries([]));
        } else {
          setLibraries([]);
        }
        const published = await invoke<{
          available: boolean;
          installed: boolean;
          bytes: number | null;
        }>("boost_reference_status", { apiUrl: resolveApiBase() });
        if (published.available && !published.installed) setBoostOffer(published.bytes ?? 0);
      })
      .catch(() => {});
  }, []);

  const chooseBook = useCallback(
    async (next: "cpp" | LibraryReference, reopen = false) => {
      if (next === book && !reopen) return;
      setHistory([]);
      setQuery("");
      setHits([]);
      setBlocked(null);
      setSearchError("");
      setScope("module");
      if (next === "cpp") {
        setBook("cpp");
        setPath(HOME_PAGE);
      } else {
        try {
          const index = await loadBoostIndex();
          const options = availableLibraries(index);
          const chosen = options.find((library) => library.id === next);
          if (!chosen) throw new Error("That library is not included in this pack.");
          setLibraries(options);
          setBook(next);
          setPath(chosen.home);
        } catch (error) {
          setSearchError(error instanceof Error ? error.message : "Library reference unavailable.");
        }
      }
    },
    [book]
  );

  const downloadBoost = useCallback(async () => {
    setBoostDownloading(true);
    setSearchError("");
    try {
      await invoke("install_boost_reference", { apiUrl: resolveApiBase() });
      clearBoostCache();
      setBoostOffer(null);
      const defaultLibrary = LIBRARY_REGISTRY.find((library) => library.downloadDefault);
      if (defaultLibrary) await chooseBook(defaultLibrary.id, true);
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : String(error));
    } finally {
      setBoostDownloading(false);
    }
  }, [chooseBook]);

  useEffect(() => {
    selectedHitRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [cursor, hits]);

  /** Results are driven from the search box, so a candidate never has to move
   *  to the mouse mid-exam: arrows move, Enter opens, Escape backs out. */
  const onSearchKey = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "ArrowDown" && hits.length > 0) {
        event.preventDefault();
        setCursor((at) => (at + 1) % hits.length);
      } else if (event.key === "ArrowUp" && hits.length > 0) {
        event.preventDefault();
        setCursor((at) => (at - 1 + hits.length) % hits.length);
      } else if (event.key === "Enter" && hits[cursor]) {
        event.preventDefault();
        go(hits[cursor].path);
      } else if (event.key === "Escape") {
        event.preventDefault();
        // Clear first; a second Escape on an empty box leaves the reference.
        if (query) {
          setQuery("");
          setHits([]);
        } else {
          onClose();
        }
      }
    },
    [cursor, go, hits, onClose, query]
  );

  // Native lockdown and client.tsx swallow Escape at window capture, so the
  // React handler never sees it; own it here the way ReferenceSheet does.
  escapeRef.current = { query, onClose };
  useEffect(() => {
    // Hidden means gone. Holding Escape while someone is typing code would
    // swallow their Escape, and owning it from an offscreen panel is worse
    // than the bug this panel is being kept alive to fix.
    if (hidden) return;
    const releaseEscape = acquireOrdinaryEscape();
    const key = (event: KeyboardEvent) => {
      // A window over the room has the key, not what lies behind it.
      if (event.key !== "Escape" || windowOverRoom()) return;
      event.preventDefault();
      const { query: current, onClose: close } = escapeRef.current;
      if (current) {
        setQuery("");
        setHits([]);
        inputRef.current?.focus();
      } else {
        close();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      releaseEscape();
    };
  }, [hidden]);

  // The search box is the point of arriving here, so it takes focus. It runs
  // on every return rather than once per mount, because the panel is no
  // longer remounted; it must not fire while hidden, or it would pull focus
  // out of the editor.
  useEffect(() => {
    if (hidden) return;
    inputRef.current?.focus();
  }, [hidden]);

  return (
    <VStack gap={0} style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" }}>
      <VStack gap={0} style={{ position: "relative", flexShrink: 0, zIndex: 5 }}>
        <HStack
          gap={2}
          align="center"
          wrap="wrap"
          style={{
            padding: "var(--spacing-2) var(--spacing-3)",
            borderBottom: "var(--border-width) solid var(--color-border)",
            flexShrink: 0,
          }}
        >
          {/* Leaving is the commonest thing anyone does here, so it is the
              leftmost control and it says where it goes. Moving back through
              pages is the rarer action and sits with the page name it acts on. */}
          <Button
            type="button"
            label="Back to contest"
            variant="secondary"
            size="sm"
            icon={<ArrowLeft size={16} aria-hidden />}
            onClick={onClose}
          />

          <span
            aria-hidden
            style={{
              width: "var(--border-width)",
              alignSelf: "stretch",
              background: "var(--color-border)",
            }}
          />

          <IconButton
            type="button"
            onClick={back}
            label="Previous reference page"
            variant="secondary"
            size="sm"
            isDisabled={history.length === 0}
            icon={<CornerUpLeft size={15} aria-hidden />}
          />
          <BookOpen size={15} aria-hidden style={{ flexShrink: 0 }} />
          <HStack
            role="group"
            aria-label="Reference libraries"
            gap={2}
            align="center"
            wrap="wrap"
            style={{ minWidth: 0 }}
          >
            <Button
              type="button"
              label="C++ reference"
              size="sm"
              variant={book === "cpp" ? "primary" : "ghost"}
              aria-pressed={book === "cpp"}
              onClick={() => void chooseBook("cpp")}
            />
            {libraries.map((library) => (
              <Button
                key={library.id}
                type="button"
                label={library.label}
                size="sm"
                variant={book === library.id ? "primary" : "ghost"}
                aria-pressed={book === library.id}
                onClick={() => void chooseBook(library.id)}
              />
            ))}
            {boostOffer !== null ? (
              <Button
                type="button"
                label={
                  boostDownloading
                    ? "Downloading libraries…"
                    : `${libraries.length ? "Update" : "Download"} libraries${boostOffer ? ` (${boostPackSize(boostOffer)})` : ""}`
                }
                size="sm"
                variant="ghost"
                icon={<Download size={15} aria-hidden />}
                isDisabled={boostDownloading}
                onClick={() => void downloadBoost()}
              />
            ) : null}
          </HStack>
          <HStack
            gap={2}
            align="center"
            style={{ marginLeft: "auto", flex: "1 1 20ch", minWidth: 0 }}
          >
            <Search size={14} aria-hidden />
            {moduleScope ? (
              <HStack role="group" aria-label="Search scope" gap={1} align="center">
                <Button
                  type="button"
                  label={`In ${moduleScope.label}`}
                  size="sm"
                  variant={scope === "module" ? "primary" : "ghost"}
                  aria-pressed={scope === "module"}
                  onClick={() => setScope("module")}
                />
                <Button
                  type="button"
                  label={`All of ${selectedLibrary?.label ?? "library"}`}
                  size="sm"
                  variant={scope === "all" ? "primary" : "ghost"}
                  aria-pressed={scope === "all"}
                  onClick={() => setScope("all")}
                />
              </HStack>
            ) : null}
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKey}
              placeholder={
                book === "cpp"
                  ? "Search, e.g. std::string or vector::push_back"
                  : `Search ${selectedLibrary?.label ?? "library"} documentation`
              }
              aria-label={
                book === "cpp"
                  ? "Search the C++ reference"
                  : `Search the ${selectedLibrary?.label ?? "library"} reference`
              }
              spellCheck={false}
              autoComplete="off"
              style={{
                font: "inherit",
                padding: "var(--spacing-1) var(--spacing-2)",
                minWidth: 0,
                flex: 1,
                border: "var(--border-width) solid var(--color-border)",
                borderRadius: "var(--radius-element)",
                background: "transparent",
                color: "inherit",
              }}
            />
            {query ? (
              <IconButton
                type="button"
                label="Clear search"
                variant="secondary"
                size="sm"
                icon={<X size={15} aria-hidden />}
                onClick={() => {
                  setQuery("");
                  setHits([]);
                  inputRef.current?.focus();
                }}
              />
            ) : null}
          </HStack>
        </HStack>
        {/* Results float over the article, so the page below never moves while typing. */}
        {query.trim() && !searchError ? (
          <VStack
            gap={0}
            style={{
              position: "absolute",
              top: "100%",
              insetInline: 0,
              zIndex: 5,
              maxHeight: "min(60vh, calc(var(--spacing-10) * 12))",
              overflow: "hidden",
              background: "var(--color-background-popover, var(--color-background-card))",
              borderBottom: "var(--border-width) solid var(--color-border)",
              boxShadow: "var(--shadow-med)",
            }}
          >
            {query.trim() && hits.length === 0 && !searchError ? (
              <HStack
                role="status"
                style={{ padding: "var(--spacing-2) var(--spacing-3)", flexShrink: 0 }}
              >
                <Text size="xsm">
                  {`No pages match "${query.trim()}" in ${book === "cpp" ? "C++" : searchModule ? (moduleScope?.label ?? "this module") : (selectedLibrary?.label ?? "library")} documentation.`}
                </Text>
              </HStack>
            ) : null}

            {hits.length > 0 ? (
              <Text
                size="xsm"
                role="status"
                style={{
                  padding: "var(--spacing-1) var(--spacing-3)",
                  opacity: 0.7,
                  flexShrink: 0,
                  borderBottom: "var(--border-width) solid var(--color-border)",
                }}
              >
                {`${hits.length} ${hits.length === 1 ? "result" : "results"} · ↑ ↓ to move, Enter to open, Esc to clear`}
              </Text>
            ) : null}

            {hits.length > 0 ? (
              <VStack
                gap={0}
                role="listbox"
                aria-label="Search results"
                style={{ minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}
              >
                {hits.map((hit, at) => (
                  <button
                    key={hit.path}
                    ref={at === cursor ? selectedHitRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={at === cursor}
                    // Scrolling beneath a stationary pointer must not replace keyboard selection.
                    onMouseMove={() => setCursor(at)}
                    onClick={() => go(hit.path)}
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      justifyContent: "space-between",
                      gap: "var(--spacing-3)",
                      textAlign: "left",
                      padding: "var(--spacing-2) var(--spacing-3)",
                      background: at === cursor ? "var(--color-border)" : "none",
                      border: "none",
                      cursor: "pointer",
                      font: "inherit",
                      color: "inherit",
                    }}
                  >
                    <Text size="sm" style={{ fontWeight: at === cursor ? 600 : 500, minWidth: 0 }}>
                      {highlight(hit.label, query)}
                    </Text>
                    <Text size="xsm" style={{ opacity: 0.65, flexShrink: 0 }}>
                      {hit.category}
                    </Text>
                  </button>
                ))}
              </VStack>
            ) : null}
          </VStack>
        ) : null}
      </VStack>

      {crumb && (
        <Text
          size="sm"
          weight="semibold"
          style={{
            padding: "var(--spacing-2) var(--spacing-3)",
            overflowWrap: "anywhere",
            flexShrink: 0,
          }}
        >
          {crumb}
        </Text>
      )}

      {blocked ? (
        <HStack
          gap={8}
          align="center"
          style={{
            padding: "var(--spacing-2) var(--spacing-3)",
            background: "var(--color-background-muted)",
            flexShrink: 0,
          }}
        >
          <Text size="xsm">
            {`"${blocked}" points outside the reference, so it is not available during the exam.`}
          </Text>
          <IconButton
            type="button"
            onClick={() => setBlocked(null)}
            style={{ marginLeft: "auto" }}
            label="Dismiss"
            variant="secondary"
            size="sm"
            icon={<X size={14} aria-hidden />}
          />
        </HStack>
      ) : null}

      {searchError && (
        <Text role="alert" type="supporting" style={{ padding: "var(--spacing-3)" }}>
          {searchError}
        </Text>
      )}

      <VStack
        ref={scrollRef}
        role="region"
        aria-label={
          book === "cpp"
            ? "C++ reference article"
            : (selectedLibrary?.articleLabel ?? "Reference article")
        }
        tabIndex={0}
        gap={0}
        paddingInline={3}
        style={{ flex: 1, minHeight: 0, overflow: "auto", overscrollBehavior: "contain" }}
      >
        {showingLibraryIndex ? (
          // The same reading column as an article, one row per module.
          <VStack
            gap={0}
            style={{
              width: "100%",
              maxWidth: "72ch",
              marginInline: "auto",
              paddingBlock: "var(--spacing-4)",
            }}
          >
            {selectedLibrary?.sections.length ? (
              <List header={`${selectedLibrary.label} modules`} density="compact" hasDividers>
                {selectedLibrary.sections.map((section) => (
                  <ListItem
                    key={section.label}
                    label={section.label}
                    endContent={<ChevronRight size={16} aria-hidden />}
                    onClick={() => go(section.path)}
                  />
                ))}
              </List>
            ) : (
              <Text role="status" size="sm">
                {`No ${selectedLibrary?.label ?? "library"} modules are available in this pack.`}
              </Text>
            )}
          </VStack>
        ) : null}
        {status.kind === "error" ? (
          <VStack gap={4} style={{ padding: "var(--spacing-6)" }}>
            <Text size="sm" style={{ fontWeight: 600 }}>
              Couldn’t open the offline reference.
            </Text>
            <Text size="xsm">{status.message}</Text>
            <Button
              label="Retry"
              variant="secondary"
              onClick={() => setReload((value) => value + 1)}
              style={{ alignSelf: "flex-start" }}
            />
          </VStack>
        ) : null}
        <div
          ref={hostRef}
          onCopy={() =>
            copyFromReference(shadowRef.current?.querySelector(".cppref-page")?.textContent)
          }
          style={{ display: showingLibraryIndex ? "none" : undefined }}
        />
      </VStack>
    </VStack>
  );
});
