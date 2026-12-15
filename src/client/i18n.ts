// i18n module (browser) — `i18n.t()` / `i18n.format`, label edit markers, and
// the runtime i18n loader the module injects with the client key.
//
//   import { i18nModule, i18n } from "@shipeasy/sdk/client/i18n";
//   shipeasy({ clientKey, modules: [i18nModule] });
//   i18n.t("checkout.title");

import { i18nRenderKeysOnly, setI18nRenderKeysOnly } from "../env";
import { hasDomEvents } from "./dom";
import { _onResetForTests, getBootstrap, type ClientModule, type Engine, type ShipeasyClientConfig } from "./core";

let _i18nLoaderInjected = false;
// The profile the loader was asked for (`ru:prod`), so `i18n.locale` and
// `i18n.format` know the language before window.i18n is installed.
let _i18nProfile: string | null = null;

/**
 * Inject the CDN i18n loader (<script src=.../sdk/i18n/loader.js data-key data-profile>)
 * which fetches profile strings at runtime and installs window.i18n. Owned by the
 * client entrypoint because it carries the client key; the server never injects it.
 * Idempotent — only the first call per page wins.
 */
function injectI18nLoader(clientKey: string, baseUrl: string, profileOpt?: string): void {
  if (_i18nLoaderInjected || typeof document === "undefined") return;
  if (!clientKey || typeof document.createElement !== "function" || !document.head) return;
  // The server SDK now emits the loader tag (with SSR strings + the public
  // client key) directly into the SSR HTML. If a keyed loader is already
  // present, it owns runtime revalidation — don't inject a duplicate.
  try {
    const existing = document.querySelector?.('script[src*="/sdk/i18n/loader.js"][data-key]');
    if (existing) {
      _i18nLoaderInjected = true;
      _i18nProfile = existing.getAttribute?.("data-profile") ?? _i18nProfile;
      return;
    }
  } catch {
    /* querySelector unavailable — fall through and inject */
  }
  _i18nLoaderInjected = true;
  try {
    const bs = getBootstrap();
    const profile = profileOpt ?? bs?.i18nProfile ?? "en:prod";
    _i18nProfile = profile;
    const s = document.createElement("script");
    s.src = `${baseUrl}/sdk/i18n/loader.js`;
    s.setAttribute("data-key", clientKey);
    s.setAttribute("data-profile", profile);
    document.head.appendChild(s);
  } catch {
    /* non-DOM runtime or partial document — i18n loader is optional */
  }
}

export {
  LABEL_MARKER_START,
  LABEL_MARKER_SEP,
  LABEL_MARKER_END,
  LABEL_MARKER_RE,
  encodeLabelMarker,
} from "../i18n-markers";
import { LABEL_MARKER_RE, encodeLabelMarker } from "../i18n-markers";
import { createI18nFormat, localeFromProfile, type I18nFormat } from "./i18n-format";
import { formatMessage, pluralCategory } from "./i18n-message";
export type { I18nFormat, I18nDateInput, I18nRelativeOptions } from "./i18n-format";

export interface LabelAttrs {
  "data-label": string;
  "data-variables"?: string;
  "data-label-desc"?: string;
}

export function labelAttrs(
  key: string,
  variables?: Record<string, string | number>,
  desc?: string,
): LabelAttrs {
  const attrs: LabelAttrs = { "data-label": key };
  if (variables) attrs["data-variables"] = JSON.stringify(variables);
  if (desc) attrs["data-label-desc"] = desc;
  return attrs;
}

// Legacy hook — kept so existing callers of `i18n.configure({ createElement })`
// don't break, but no longer consumed by tEl/rich. New code should use
// `configure({ components })` to override rich-text tag rendering.
let _createElement: ((tag: string, props: object, children: string) => unknown) | null = null;
// Touched only to silence unused-variable warnings under strict tsconfigs.
void _createElement;

// ---- SSR i18n store -----------------------------------------------------------
//
// The server SDK (@shipeasy/sdk/server) populates an AsyncLocalStorage-backed
// store per request and registers a getter under a shared Symbol so this client
// module can reach it without a direct import (the two are separate bundles).
//
// In the browser the symbol is never set, so getSSRI18nStore() returns null and
// all paths fall back to window.i18n (populated by the CDN loader script) or to
// the hardcoded fallback string in tEl().
//
// Next.js compiles RSC and the SSR-of-client-components pass into separate
// module graphs. Server Components import @shipeasy/sdk/server, which installs
// the getter; "use client" components only import this module, so the SSR pass
// for them can run in a graph where the server module never evaluated and the
// getter is missing. To keep SSR strings reachable in that case, fall back to
// reading the shared cache Map directly — the server SDK parks it on globalThis
// under the same registry-shared Symbol.for() key, so it's visible across
// module instances.

const _I18N_SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n");
const _I18N_CACHE_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n-cache");
const _EDIT_MODE_SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-edit-mode");

type _SSRI18nStore = { strings: Record<string, string>; locale: string };

function getSSRI18nStore(): _SSRI18nStore | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fromGetter = (globalThis as any)[_I18N_SSR_SYM]?.() as _SSRI18nStore | null | undefined;
  if (fromGetter && Object.keys(fromGetter.strings).length > 0) return fromGetter;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cache = (globalThis as any)[_I18N_CACHE_SYM] as Map<string, _SSRI18nStore> | undefined;
  if (cache) {
    for (const v of cache.values()) {
      if (Object.keys(v.strings).length > 0) return v;
    }
  }
  return fromGetter ?? null;
}

// Server-side fallback symbol kept in lockstep with server/index.ts so the
// client module can read edit-mode without depending on server/index.ts having
// installed its property getter on globalThis. Next.js bundles RSC, SSR and
// Edge layers separately — the layer that runs t() may not be the one that
// imported `@shipeasy/sdk/server`, so the getter side-effect can't be relied
// on. Reading the fallback symbol directly works regardless of import order.
const _EDIT_MODE_FALLBACK_SYM = Symbol.for("@shipeasy/sdk:ssr-edit-mode-fallback");

function isEditLabelsMode(): boolean {
  if (typeof window !== "undefined") {
    // Client: live URL param OR the persisted se_edit_labels cookie. The cookie
    // is what keeps edit mode (and marker emission) alive across navigations
    // after the first ?se_edit_labels=1 visit — matching the server resolution
    // and the devtools detection, so SSR and client agree without the payload
    // carrying an editLabels flag.
    return (
      new URLSearchParams(location.search).has("se_edit_labels") ||
      /(?:^|;\s*)se_edit_labels=1(?:;|$)/.test(document.cookie)
    );
  }
  // SSR: read directly from globalThis where the server SDK writes it.
  // Try the property getter first (more accurate via ALS), then fall back to
  // the plain global so we still get the right answer when only one of the
  // two SDK module instances was loaded in this RSC/SSR layer.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const val = (globalThis as any)[_EDIT_MODE_SSR_SYM];
  if (typeof val === "boolean") return val;
  if (typeof val === "function") return (val as () => boolean)();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fb = (globalThis as any)[_EDIT_MODE_FALLBACK_SYM];
  return typeof fb === "boolean" ? fb : false;
}

/**
 * Values for a message's arguments. A `Date` (or epoch ms / ISO string) feeds
 * `{d, date}` / `{d, time}`; numbers feed `{n, number}`, plural and
 * selectordinal; anything feeds `{name}`, `{{name}}` and select.
 */
export type I18nVariables = Record<string, string | number | Date | null | undefined>;
export type I18nTagRenderer = (content: string) => unknown;
export type I18nRichComponents = Record<string, I18nTagRenderer>;

// ---- Branded string types ----
//
// Both brands are optional phantom properties so plain string literals are
// assignable in either direction:
//   - any `string` flows into a parameter typed `I18nKey` (the brand widens
//     out), so callers don't need to cast every key literal.
//   - the result of `i18n.t()` (`I18nString`) is also a `string` and can be
//     passed anywhere a string is expected, while still being narrowable in
//     APIs that want to enforce "this came from i18n".
//
// Use `I18nKey` to type config maps / catalogs of translation keys. Use
// `I18nString` for component props / fn args that should only accept
// translated text (e.g. `title: I18nString`) — TS will then nudge callers
// toward `i18n.t(...)` instead of hardcoded literals via a lint rule.

declare const __i18nKeyBrand: unique symbol;
declare const __i18nStringBrand: unique symbol;

export type I18nKey = string & { readonly [__i18nKeyBrand]?: never };
export type I18nString = string & { readonly [__i18nStringBrand]?: never };

// ---- Messages ----
//
// Every value and fallback renders through formatMessage (./i18n-message):
// `{{name}}` / `{name}` interpolation plus ICU number, date, time, plural,
// selectordinal and select arguments — the same subset, with the same output,
// as the CDN loader's window.i18n.t and the server SDKs.
//
// Plurals work two ways, both keyed off `variables.count` for suffix keys:
//
//   1. Suffix keys — `t("q.count", "{{count}} questions", { count })` first
//      looks up `q.count.<category>` (category from Intl.PluralRules for the
//      active locale: zero/one/two/few/many/other), then `q.count.other`, then
//      `q.count` itself. Russian ships `q.count.one` / `.few` / `.many`.
//   2. ICU plural blocks inside any value or fallback —
//      `{count, plural, =0 {none} one {# question} other {# questions}}`.
//      `#` is the count; `=N` exact matches win over the category.

function _pluralCount(variables?: I18nVariables): number | undefined {
  const c = variables?.count;
  return typeof c === "number" && Number.isFinite(c) ? c : undefined;
}

function _currentI18nLocale(): string | null {
  if (typeof window !== "undefined" && window.i18n) return window.i18n.locale;
  return getSSRI18nStore()?.locale ?? null;
}

// ---- Built-in HTML tag renderers for i18n.rich() ----
//
// Default renderers for common inline HTML tags. In the browser they return
// real DOM nodes via `document.createElement`. In Node/SSR they return the
// equivalent HTML string. Detected once at module load so callers don't have
// to pay the typeof check per call.

const _IS_BROWSER = typeof document !== "undefined";
const _RICH_HTML_TAGS = [
  "b",
  "i",
  "u",
  "s",
  "em",
  "strong",
  "del",
  "ins",
  "mark",
  "small",
  "code",
  "pre",
  "kbd",
  "sub",
  "sup",
  "span",
  "a",
  "p",
  "br",
  "hr",
] as const;

function _makeBuiltinTags(): I18nRichComponents {
  const tags: I18nRichComponents = {};
  for (const tag of _RICH_HTML_TAGS) {
    tags[tag] = _IS_BROWSER
      ? (text: string) => {
          const el = document.createElement(tag);
          if (tag !== "br" && tag !== "hr") el.textContent = text;
          return el;
        }
      : (text: string) => (tag === "br" || tag === "hr" ? `<${tag}>` : `<${tag}>${text}</${tag}>`);
  }
  return tags;
}

const _builtinTags: I18nRichComponents = _makeBuiltinTags();
let _configuredComponents: I18nRichComponents = {};

// Match either <tag>content</tag> or self-closing <tag/>. Tag names are
// limited to ASCII identifier characters — we don't try to support arbitrary
// XML names, which keeps the regex safe and the AST shallow.
const _RICH_TAG_RE = /<(\w+)(?:\s*\/>|>([\s\S]*?)<\/\1>)/g;

function _parseRichText(text: string, components: I18nRichComponents): unknown {
  const parts: unknown[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let allStrings = true;

  _RICH_TAG_RE.lastIndex = 0;
  while ((match = _RICH_TAG_RE.exec(text)) !== null) {
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index));
    const tag = match[1];
    const content = match[2] ?? "";
    const renderer = components[tag] ?? _configuredComponents[tag] ?? _builtinTags[tag];
    if (renderer) {
      const rendered = renderer(content);
      if (typeof rendered !== "string") allStrings = false;
      parts.push(rendered);
    } else {
      // No renderer — fall back to passthrough text content.
      parts.push(content);
    }
    lastIndex = _RICH_TAG_RE.lastIndex;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));

  if (allStrings) return parts.join("");
  return parts;
}

/**
 * Universal i18n facade. Backed by the `window.i18n` global the loader
 * script installs. Returns the key itself when the loader hasn't run
 * (SSR, missing script tag, before profile fetch completes), so call
 * sites never need to null-check.
 */
function _resolveTranslation(key: string, variables?: I18nVariables): string | undefined {
  // A loader that formats messages itself (window.i18n.icu) also resolves
  // suffix keys: one call, and its output is final — formatting it again would
  // re-parse braces that came from variable values.
  if (_loaderFormats()) {
    const v = window.i18n!.t(key, variables as Record<string, string | number> | undefined);
    return v === key ? undefined : v;
  }
  // Plural suffix keys: with a numeric `count`, prefer `key.<category>` then
  // `key.other` before the bare key (see "Messages" above).
  const n = _pluralCount(variables);
  if (n !== undefined) {
    const cat = pluralCategory(_currentI18nLocale(), n);
    const candidates = cat === "other" ? [`${key}.other`] : [`${key}.${cat}`, `${key}.other`];
    for (const k of candidates) {
      const v = _resolveTranslationExact(k, variables);
      if (v !== undefined) return v;
    }
  }
  return _resolveTranslationExact(key, variables);
}

function _loaderFormats(): boolean {
  return typeof window !== "undefined" && Boolean(window.i18n?.icu);
}

/** Render a fallback string as a message. */
function _renderFallback(fallback: string, variables?: I18nVariables): string {
  return formatMessage(fallback, variables, _currentI18nLocale());
}

function _resolveTranslationExact(key: string, variables?: I18nVariables): string | undefined {
  const v = _lookupTranslation(key, variables);
  return v === undefined ? undefined : formatMessage(v, variables, _currentI18nLocale());
}

// The raw value of `key`. An older loader's t() already substituted
// `{{name}}`; formatMessage leaves that text alone and expands the rest.
function _lookupTranslation(key: string, variables?: I18nVariables): string | undefined {
  if (typeof window !== "undefined" && window.i18n) {
    const v = window.i18n.t(key, variables as Record<string, string | number> | undefined);
    return v === key ? undefined : v;
  }
  const store = getSSRI18nStore();
  if (store?.strings[key]) return store.strings[key];
  return undefined;
}

export interface I18nFacade {
  t<F extends string>(key: I18nKey, fallback: F, variables?: I18nVariables): F & I18nString;
  t(key: I18nKey, variables?: I18nVariables): I18nString;
  rich(
    key: I18nKey,
    fallback: string,
    components?: I18nRichComponents,
    variables?: I18nVariables,
  ): unknown;
  tEl<F extends string>(
    key: I18nKey,
    fallback: F,
    variables?: I18nVariables,
    desc?: string,
  ): F & I18nString;
  configure(opts: {
    components?: I18nRichComponents;
    createElement?: (tag: string, props: object, children: string) => unknown;
    /** Render keys verbatim instead of resolving values (default: env==test). */
    renderKeysOnly?: boolean;
  }): void;
  /**
   * The active locale as a BCP 47 tag (`"ru"`, `"pt-BR"`): the one the loader
   * installed, else the SSR request's profile, else the configured profile.
   * `null` when none is known (no loader, no profile).
   */
  readonly locale: string | null;
  /**
   * Locale-bound formatters (`Intl` under the hood) that follow the active
   * profile: `i18n.format.date(d)`, `.time`, `.number`, `.currency`, `.list`,
   * `.relative`. Each call reads `i18n.locale` afresh, so a profile change
   * shows on the next render — re-render on `i18n.onUpdate()`.
   */
  readonly format: I18nFormat;
  readonly ready: boolean;
  whenReady(opts?: { timeoutMs?: number }): Promise<void>;
  onUpdate(cb: () => void): () => void;
}

function _activeLocale(): string | null {
  if (typeof window !== "undefined" && window.i18n?.locale) return window.i18n.locale;
  if (typeof window === "undefined") {
    const store = getSSRI18nStore();
    if (store?.locale) return store.locale;
  }
  return localeFromProfile(_i18nProfile ?? getBootstrap()?.i18nProfile);
}

export const i18n: I18nFacade = {
  t(key: string, fallbackOrVars?: string | I18nVariables, maybeVars?: I18nVariables): string {
    // renderKeysOnly (default: env==test): return the key verbatim, skipping
    // value resolution, edit-label markers, and interpolation — tests assert
    // against the stable key, not translatable copy.
    if (i18nRenderKeysOnly()) return key;
    let fallback: string | undefined;
    let variables: I18nVariables | undefined;
    if (typeof fallbackOrVars === "string") {
      fallback = fallbackOrVars;
      variables = maybeVars;
    } else {
      variables = fallbackOrVars;
    }
    const resolved = _resolveTranslation(key, variables);
    if (resolved !== undefined) {
      // SSR + edit-labels: wrap with marker so devtools can pick up the key
      // and variable values without reverse-lookups. On the client the patched
      // window.i18n.t already wraps the string for us, so resolved comes back
      // marker-wrapped — no double-wrap here.
      if (typeof window === "undefined" && isEditLabelsMode()) {
        return encodeLabelMarker(key, resolved, variables);
      }
      return resolved;
    }
    if (fallback !== undefined) {
      const text = _renderFallback(fallback, variables);
      if (typeof window === "undefined" && isEditLabelsMode()) {
        return encodeLabelMarker(key, text, variables);
      }
      return text;
    }
    return key;
  },
  /**
   * Translate a key whose value contains `<tag>content</tag>` segments and
   * render the tagged segments via per-call `components`, `configure()`-supplied
   * components, or the built-in HTML tag renderers.
   *
   * Return shape:
   *   - all renderers return strings → returns a concatenated `string`
   *   - any renderer returns a non-string (e.g. JSX, DOM node) → returns
   *     `Array<string | T>` and the caller is responsible for rendering
   *
   * Framework-agnostic: this method does pure string parsing + callback
   * execution. No React / DOM dependency in the SDK itself.
   */
  rich(
    key: string,
    fallback: string,
    components?: I18nRichComponents,
    variables?: I18nVariables,
  ): unknown {
    if (i18nRenderKeysOnly()) return key;
    const resolved = _resolveTranslation(key, variables);
    const raw = resolved ?? _renderFallback(fallback, variables);
    return _parseRichText(raw, components ?? {});
  },
  /**
   * Translate a key and return a framework element (e.g. React <span>)
   * carrying `data-label` / `data-variables` attributes so the ShipEasy
   * devtools "Edit labels" overlay can highlight and edit it in place.
   *
   * Requires a one-time setup call: `i18n.configure({ createElement })`.
   * The returned value is whatever `createElement` returns — pass React's
   * `createElement`, Vue's `h`, Solid's `createSignal`-based factory, etc.
   *
   * Falls back to a plain translated string if `createElement` was not
   * configured (e.g. server-side or in non-JSX contexts).
   */

  /**
   * @deprecated Use `t(key, fallback, variables)` instead. tEl() now delegates
   * to t() and returns the translated string. Prior behaviour (createElement
   * wrapping + edit-mode markers) was a devtools feature that conflicted with
   * type-safe usage and has been removed.
   */
  tEl<F extends string>(key: string, fallback: F, variables?: I18nVariables, _desc?: string): F {
    if (i18nRenderKeysOnly()) return key as F;
    if (isEditLabelsMode()) {
      const resolved = _resolveTranslation(key, variables);
      const text = resolved ?? _renderFallback(fallback, variables);
      return encodeLabelMarker(key, text, variables) as F;
    }
    return (this as I18nFacade).t<F>(key, fallback, variables);
  },
  /**
   * Configure global rich-text component overrides and (legacy) the createElement
   * factory. `components` registers default renderers used by `rich()` when no
   * per-call override is supplied (e.g. swap `<a>` for a framework Link).
   */
  configure(opts: {
    components?: I18nRichComponents;
    createElement?: (tag: string, props: object, children: string) => unknown;
    renderKeysOnly?: boolean;
  }): void {
    if (opts.components) {
      _configuredComponents = { ..._configuredComponents, ...opts.components };
    }
    if (opts.createElement) _createElement = opts.createElement;
    setI18nRenderKeysOnly(opts.renderKeysOnly);
  },
  get locale(): string | null {
    return _activeLocale();
  },
  format: createI18nFormat(() => _activeLocale()),
  get ready(): boolean {
    if (typeof window !== "undefined" && window.i18n) return Boolean(window.i18n.locale);
    return false;
  },
  /**
   * Resolves when the loader has installed window.i18n and fetched a profile.
   *
   * The loader is a deferred script, so an SPA's modules are usually ready
   * before it is: `await i18n.whenReady({ timeoutMs })` before `hydrateRoot`
   * keeps the first render translated. `timeoutMs` resolves anyway after that
   * long, so a failed or blocked profile fetch (which never fires
   * se:i18n:ready) can't hold the app — it renders the fallbacks and picks the
   * strings up via `onUpdate` if they land later. Omit it to wait indefinitely.
   */
  whenReady(opts?: { timeoutMs?: number }): Promise<void> {
    if (typeof window === "undefined") return Promise.resolve();
    if (window.i18n?.locale) return Promise.resolve();
    // No DOM (React Native) → the loader that installs window.i18n never runs;
    // resolve rather than hang on a se:i18n:ready event that can't fire.
    if (!hasDomEvents()) return Promise.resolve();
    // window.i18n not yet installed — wait for the se:i18n:ready DOM event.
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const handler = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      window.addEventListener("se:i18n:ready", handler, { once: true });
      const timeoutMs = opts?.timeoutMs;
      if (typeof timeoutMs === "number" && timeoutMs >= 0) {
        timer = setTimeout(() => {
          window.removeEventListener("se:i18n:ready", handler);
          resolve();
        }, timeoutMs);
      }
    });
  },
  /**
   * Subscribe to string changes: fires when the loader first installs the
   * profile (se:i18n:ready) and on every later locale/profile update. Returns
   * an unsubscribe fn. A subscriber registered before the loader ran is the
   * one that needs the first-install call most — anything rendered from the
   * fallbacks must re-render once the real strings are in.
   */
  onUpdate(cb: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    if (window.i18n) return window.i18n.on("update", cb);
    // No DOM (React Native) → window.i18n is never installed; nothing to subscribe to.
    if (!hasDomEvents()) return () => {};
    // window.i18n not yet installed — on se:i18n:ready, notify (the strings
    // just went from none to the profile) and forward later updates.
    let unsub = () => {};
    let active = true;
    const handler = () => {
      if (!active) return;
      if (window.i18n) unsub = window.i18n.on("update", cb);
      cb();
    };
    window.addEventListener("se:i18n:ready", handler, { once: true });
    return () => {
      active = false;
      window.removeEventListener("se:i18n:ready", handler);
      unsub();
    };
  },
};

// No key-based auto-init: the server no longer embeds a key in __SE_BOOTSTRAP
// (it only holds the server key, which must stay server-side). The browser must
// initialise explicitly with its own client key:
//   import { shipeasy } from "@shipeasy/sdk/client";
//   shipeasy({ clientKey: process.env.NEXT_PUBLIC_SHIPEASY_CLIENT_KEY ?? "" });
// __SE_BOOTSTRAP still provides flags/configs/experiments/i18n DATA for first
// paint; readers fall back to safe defaults until shipeasy({ clientKey }) runs.


/** Per-engine i18n wiring: renderKeysOnly + the runtime loader injection. */
export class I18nState {
  constructor(private readonly engine: Engine) {}

  onConfigure(opts: ShipeasyClientConfig): void {
    // Honour an explicit renderKeysOnly override (else it defaults to env==test).
    setI18nRenderKeysOnly(opts.i18n?.renderKeysOnly);
    // Inject the runtime i18n loader with the client key. The server doesn't
    // (it doesn't hold the client key); the SSR loader tag covers first paint,
    // then this loader fetches fresh strings client-side.
    injectI18nLoader(opts.clientKey, opts.baseUrl ?? this.engine.baseUrl, opts.i18nProfile);
  }
}

/** The i18n module. Pass it to `shipeasy({ modules: [...] })`. */
export const i18nModule: ClientModule<I18nState> = {
  name: "i18n",
  create: (engine) => new I18nState(engine),
};

_onResetForTests(() => {
  _i18nLoaderInjected = false;
  _i18nProfile = null;
});
