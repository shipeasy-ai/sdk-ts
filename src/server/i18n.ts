// i18n module (server) — SSR translation labels for `i18n.t()` during render,
// the label-edit mode flag, and the i18n loader tag in the bootstrap.
//
//   import { i18nModule } from "@shipeasy/sdk/server/i18n";
//   await shipeasy({ serverKey, modules: [i18nModule] });

import { AsyncLocalStorage } from "node:async_hooks";

import { setI18nRenderKeysOnly } from "../env";
import type { Engine, ServerModule, ServerModuleInstance } from "./core";

// ---- i18n SSR helpers ----
//
// The `i18n` facade fetches translation labels per-request and makes them
// available to `i18n.t()` calls inside "use client" components during SSR.
//
// Cross-bundle communication: the server module writes a getter into a shared
// Symbol.for global; the client module reads it. Symbol.for() is registry-global
// so it works even when server and client are separate JS bundles.
//
// AsyncLocalStorage (Node.js / CF Workers) provides per-request isolation so
// concurrent requests don't mix translation data.
const _I18N_SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n");
const _EDIT_MODE_SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-edit-mode");

interface I18nStore {
  strings: Record<string, string>;
  locale: string;
}

const _i18nALS = new AsyncLocalStorage<I18nStore>();

// i18n strings are not request-specific — they're per-profile data shared by
// every visitor on the same locale. React Server Components each render in
// their own async context, so layout's `enterWith()` doesn't propagate to the
// page's renderer. To make the SSR strings reachable across components in the
// same request (and across module-instance boundaries between Next.js's RSC,
// SSR and edge layers), we also park them on a registry-shared globalThis Map
// keyed by profile. ALS is still the read fast path; the global Map is the
// fallback when an async resource boundary blanked the store.
//
// Each entry carries `fetchedAt` so the cache expires: without it, the first
// successful fetch pins the strings for the lifetime of the (potentially
// long-lived) worker isolate, so an admin edit to a label never becomes visible
// — the SSR bootstrap keeps embedding the stale value. The TTL mirrors the
// `next: { revalidate: 60 }` on the underlying fetch, so a published change
// propagates within ~60s instead of "never until the isolate recycles".
const _I18N_CACHE_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n-cache");
const I18N_CACHE_TTL_MS = 60_000;
type CachedI18n = I18nStore & { fetchedAt: number };
type I18nCache = Map<string, CachedI18n>;
const _i18nCache: I18nCache =
  ((globalThis as Record<symbol, unknown>)[_I18N_CACHE_SYM] as I18nCache | undefined) ??
  ((globalThis as Record<symbol, unknown>)[_I18N_CACHE_SYM] = new Map<string, CachedI18n>());

// Register i18n getter into global symbol so the client module can read it
// during SSR without importing this server module. Read order:
//   1. Current async-context's ALS store (set by this request's i18n.init)
//   2. Global per-profile cache populated by any earlier successful fetch
//      (lets sibling Server Components share strings even when their async
//      contexts were spawned independently and ALS doesn't propagate).
(globalThis as Record<symbol, unknown>)[_I18N_SSR_SYM] = () => {
  const fromALS = _i18nALS.getStore();
  if (fromALS && Object.keys(fromALS.strings).length > 0) return fromALS;
  // Fall back to the most-recently-populated profile entry. With a single
  // app-wide profile this is unambiguous; multi-profile apps should pass
  // i18nDefaultProfile per request and accept that this fallback is best-effort.
  for (const v of _i18nCache.values()) {
    if (Object.keys(v.strings).length > 0) return v;
  }
  return fromALS ?? null;
};

// Edit mode: per-request via AsyncLocalStorage to prevent one request's
// `?se_edit_labels=1` from poisoning every other concurrent request in the
// same isolate (CF Workers / Node SSR).
//
// Next.js bundles this module separately into RSC, SSR and edge layers, so
// each gets its own JS evaluation. To make all of them agree on ONE ALS
// instance (otherwise the setter in layer A writes to a different store than
// the getter in layer B reads from), the ALS itself is parked on globalThis
// under a registry-shared Symbol.for() key.
const _EDIT_MODE_ALS_SYM = Symbol.for("@shipeasy/sdk:ssr-edit-mode-als");
type GlobalWithALS = Record<symbol, unknown> & {
  [_EDIT_MODE_ALS_SYM]?: AsyncLocalStorage<boolean>;
};
const _editModeALS: AsyncLocalStorage<boolean> =
  ((globalThis as GlobalWithALS)[_EDIT_MODE_ALS_SYM] as AsyncLocalStorage<boolean> | undefined) ??
  ((globalThis as GlobalWithALS)[_EDIT_MODE_ALS_SYM] = new AsyncLocalStorage<boolean>());

// Reads check ALS first (correct per-request value when async context still
// chains through to the renderer); fall back to a process-global last-write
// when React's render boundary spawned a fresh async resource that lost the
// ALS store. The fallback can be wrong under concurrent requests with
// different edit-modes — accepted because (a) edit mode is a dev-time
// flag rarely toggled per request and (b) ALS still wins when it has data.
const _EDIT_MODE_FALLBACK_SYM = Symbol.for("@shipeasy/sdk:ssr-edit-mode-fallback");
type GlobalWithFallback = Record<symbol, unknown> & { [_EDIT_MODE_FALLBACK_SYM]?: boolean };
if ((globalThis as GlobalWithFallback)[_EDIT_MODE_FALLBACK_SYM] === undefined) {
  (globalThis as GlobalWithFallback)[_EDIT_MODE_FALLBACK_SYM] = false;
}
Object.defineProperty(globalThis, _EDIT_MODE_SSR_SYM, {
  get: () =>
    _editModeALS.getStore() ??
    ((globalThis as GlobalWithFallback)[_EDIT_MODE_FALLBACK_SYM] as boolean | undefined) ??
    false,
  set: (v: unknown) => {
    const b = Boolean(v);
    // workerd does not implement AsyncLocalStorage.enterWith() — every
    // assignment to the SSR symbol would crash the worker with
    // "asyncLocalStorage.enterWith() is not implemented". Swallow it; the
    // fallback global below still gives us a per-isolate value (correctness
    // only degrades under concurrent requests with mixed edit-mode, which
    // is dev-only and rare).
    try {
      _editModeALS.enterWith(b);
    } catch {
      /* workerd: enterWith unsupported, fall back to global below */
    }
    (globalThis as GlobalWithFallback)[_EDIT_MODE_FALLBACK_SYM] = b;
  },
  configurable: true,
});

export interface I18nForRequest {
  strings: Record<string, string>;
  locale: string;
}

export const i18n = {
  /**
   * Fetch translation labels for the current request and store them in an
   * async-local context so `i18n.t()` / `i18n.tEl()` in SSR'd client
   * components return the real translated strings instead of the key.
   *
   * Call once per request in the root layout (or page). Failure is silent —
   * `i18n.t()` falls back to the hardcoded fallback arg when no labels are
   * loaded.
   *
   * @param key     SDK client key (NEXT_PUBLIC_SHIPEASY_CLIENT_KEY)
   * @param profile i18n profile identifier, e.g. "en:prod"
   * @param cdnBaseUrl Optional override for the i18n CDN origin (default:
   *                   https://cdn.shipeasy.ai — see DEFAULT_I18N_CDN. The
   *                   historical cdn.i18n.shipeasy.ai host was never wired up
   *                   and does not resolve; don't point anything at it.)
   */
  async init(key: string, profile: string, cdnBaseUrl?: string): Promise<void> {
    // Skip if THIS request's ALS already has loaded strings.
    const existingALS = _i18nALS.getStore();
    if (existingALS && Object.keys(existingALS.strings).length > 0) return;
    // Skip the fetch if the global cache has a *fresh* entry (any prior request,
    // or a sibling Server Component in this request that ran first with a good
    // key). Still call enterWith so this async ctx's getStore() works. Entries
    // older than the TTL fall through to a re-fetch so published edits surface.
    const cached = _i18nCache.get(profile);
    if (
      cached &&
      Object.keys(cached.strings).length > 0 &&
      Date.now() - cached.fetchedAt < I18N_CACHE_TTL_MS
    ) {
      _i18nALS.enterWith(cached);
      return;
    }
    const labels = await fetchLabelsForSSR({ key, profile, cdnBaseUrl }).catch(() => null);
    const locale = profile.split(":")[0] || "en";
    const store: I18nStore = { strings: labels?.strings ?? {}, locale };
    if (Object.keys(store.strings).length > 0) {
      _i18nCache.set(profile, { ...store, fetchedAt: Date.now() });
    } else if (cached && Object.keys(cached.strings).length > 0) {
      // Re-fetch failed (network blip / transient 5xx) but we still hold a stale
      // entry — keep serving it rather than regressing to key fallbacks. Leave
      // its timestamp so the next request retries instead of pinning the stale
      // copy for another full TTL.
      _i18nALS.enterWith(cached);
      return;
    }
    _i18nALS.enterWith(store);
  },

  /**
   * Return the translation strings loaded for the current request.
   * Use this to include i18n data in the SSR bootstrap payload so the
   * client doesn't need an extra network round-trip.
   */
  getForRequest(): I18nForRequest {
    return _i18nALS.getStore() ?? { strings: {}, locale: "en" };
  },
};

export interface LabelFile {
  v: number;
  profile: string;
  strings: Record<string, string>;
}

export interface FetchLabelsOptions {
  key: string;
  profile: string;
  cdnBaseUrl?: string;
  timeoutMs?: number;
}

// The SDK ships a single CDN host. The historical "labels manifest" endpoint
// (`cdn.i18n.shipeasy.ai/labels/{key}/{profile}/manifest.json`) was never wired
// up in the worker, so SSR i18n always returned empty strings — and the page
// rendered raw `{{var}}` templates and key fallbacks. The actual production
// endpoint is `cdn.shipeasy.ai/sdk/i18n/strings`, the same one the client
// loader hits, returning `{ locale, strings }` for the requested profile.
const DEFAULT_I18N_CDN = "https://cdn.shipeasy.ai";

async function fetchJson<T>(
  url: string,
  timeoutMs = 2000,
  headers?: Record<string, string>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers,
      next: { revalidate: 60 },
    } as RequestInit);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    // Awaited inside the try so the abort timer also bounds the body read.
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLabelsForSSR(opts: FetchLabelsOptions): Promise<LabelFile | null> {
  const cdn = opts.cdnBaseUrl ?? DEFAULT_I18N_CDN;
  try {
    const body = await fetchJson<{ locale: string; strings: Record<string, string> }>(
      `${cdn}/sdk/i18n/strings?profile=${encodeURIComponent(opts.profile)}`,
      opts.timeoutMs,
      { "X-SDK-Key": opts.key },
    );
    return {
      v: 1,
      profile: opts.profile,
      strings: body.strings ?? {},
    };
  } catch {
    return null;
  }
}

/** Per-request i18n wiring `shipeasy()` runs when the i18n module is configured. */
export class I18nState {
  constructor(private readonly engine: Engine) {}

  /** Flip label-edit mode, apply renderKeysOnly, and load this request's labels. */
  async prepareRequest(opts: {
    serverKey: string;
    profile: string;
    editLabels: boolean;
    renderKeysOnly?: boolean;
  }): Promise<void> {
    setI18nRenderKeysOnly(opts.renderKeysOnly);
    (globalThis as Record<symbol, unknown>)[_EDIT_MODE_SSR_SYM] = opts.editLabels;
    if (opts.serverKey) await i18n.init(opts.serverKey, opts.profile);
  }

  forRequest(): I18nForRequest {
    return i18n.getForRequest();
  }
}

/** The i18n module. Pass it to `shipeasy({ modules: [...] })`. */
export const i18nModule: ServerModule<I18nState> = {
  name: "i18n",
  create: (engine) => new I18nState(engine),
};
