// ShipEasy browser SDK — calls /sdk/evaluate on identify(), logs exposures + events via /collect.

import { Telemetry, DEFAULT_TELEMETRY_URL } from "../telemetry";
import { isProductionEnv, i18nRenderKeysOnly, setI18nRenderKeysOnly } from "../env";
import {
  writeOverrideCookie,
  clearOverrideCookie,
  setConfiguredCookieDomain,
} from "../devtools-contract/cookie-domain";
import { CAPABILITIES_BRIDGE_KEY, type CapabilitiesBridge } from "../devtools-contract/capabilities";
import {
  ENGINE_BRIDGE_KEY,
  type DevtoolsEngineBridge,
  type DevtoolsOverridesSnapshot,
  type DevtoolsStateEvent,
} from "../devtools-contract/bridge";
import type { DevtoolsCapabilities } from "../devtools-contract/capabilities";
import { logger, setLogLevel, safeRun, type LogLevel } from "../logger";
import { setInternalReportContext } from "../internal-report";
import {
  buildSeeEvent,
  createObjectExtrasStore,
  isExpected,
  markCorrelated,
  mergeAmbientExtras,
  SeeLimiter,
  startControlFlowChain,
  startSeeChain,
  startSeeViolationChain,
  type Consequence,
  type SeeChain,
  type SeeControlFlowChain,
  type SeeErrorEvent,
  type SeeExtras,
  type SeeKind,
  type SeeViolationChain,
  type Violation,
} from "../see/core";

export type {
  Consequence,
  SeeChain,
  SeeControlFlowChain,
  SeeErrorEvent,
  SeeExtras,
  SeeKind,
  SeeViolationChain,
  Violation,
};
export { LOG_LEVELS } from "../logger";
export type { LogLevel };

declare global {
  interface Window {
    i18n?: {
      t: (key: string, vars?: Record<string, string | number>) => string;
      ready: (cb: () => void) => void;
      on: (event: "update", cb: () => void) => () => void;
      locale: string | null;
    };
  }
}

// Reported as `sdk_version` on every see() event. Keep equal to package.json
// `version` — src/__tests__/version.test.ts fails the build when they drift.
export const version = "9.6.0";

// ---- Types ----

export interface User {
  user_id?: string;
  [attr: string]: unknown;
}

export interface ExperimentResult<P> {
  inExperiment: boolean;
  group: string;
  params: P;
}

/** Options object form of `getExperiment` — the legacy `decode`/`variants`
 *  positional args plus per-call exposure control. */
export interface GetExperimentOptions<P> {
  /** Decode the raw stored params into the typed shape callers want. */
  decode?: (raw: unknown) => P;
  /** Variant-specific param overrides merged on top of group params. */
  variants?: Record<string, Partial<P>>;
  /**
   * Override automatic exposure logging for this read. Defaults to the client's
   * setting (`disableAutoExposure` flips it). `false` reads the variant without
   * logging an exposure — pair with `logExposure(name)` at render time.
   */
  logExposure?: boolean;
}

/**
 * Why a flag evaluated the way it did (LaunchDarkly variationDetail parity).
 * Computed at the client boundary:
 *   - CLIENT_NOT_READY — no eval result yet (identify() hasn't resolved)
 *   - FLAG_NOT_FOUND   — the gate name isn't present in the eval result
 *   - OFF              — folded into DEFAULT here (the server pre-evaluates the
 *     gate's enabled/killed state into a plain boolean, so the browser can't
 *     distinguish a disabled gate from one a rule denied)
 *   - OVERRIDE         — a local override or a ?se_gate_/?se_ks_ URL override
 *     decided the value
 *   - RULE_MATCH       — the gate evaluated true
 *   - DEFAULT          — the gate evaluated false
 */
export const FLAG_REASONS = [
  "CLIENT_NOT_READY",
  "FLAG_NOT_FOUND",
  "OFF",
  "OVERRIDE",
  "RULE_MATCH",
  "DEFAULT",
] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];

export interface FlagDetail {
  value: boolean;
  reason: FlagReason;
}

/** Options object form of `getConfig` — keeps the legacy `decode` callback and
 *  adds a `defaultValue` returned when the config key is absent. */
export interface GetConfigOptions<T = unknown> {
  /** Decode the raw stored value into the typed shape callers want. */
  decode?: (raw: unknown) => T;
  /** Returned when the config key is absent (not overridden, not in the eval result). */
  defaultValue?: T;
}

interface EvalExpResult {
  inExperiment: boolean;
  group: string;
  params: Record<string, unknown>;
  /** The universe this experiment belongs to — lets `universe(name).assign()`
   *  find the enrolled experiment within a universe. */
  universe?: string;
}

interface EvalResponse {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<string, EvalExpResult>;
  /** Per-universe param defaults (name → default map) so `universe(name).get()`
   *  resolves to the universe default even when the unit is not enrolled. */
  universes?: Record<string, { defaults: Record<string, unknown> }>;
  /**
   * Killswitch state, flattened by the server. A boolean means the killswitch
   * is whole-killed; an object means it's not whole-killed and carries per-
   * switch booleans.
   */
  killswitches?: Record<string, boolean | Record<string, boolean>>;
  /**
   * Newly-assigned sticky entries (doc 20 §2). The worker returns these so the
   * browser can merge them into the `__se_sticky` cookie. Present only when
   * sticky bucketing is on and at least one assignment was made/refreshed.
   */
  sticky?: Record<string, StickyCookieEntry>;
  /**
   * Project capability flags for the devtools overlays (worker blob format ≥6).
   * `allow_public_tickets` drives the "file a public bug" affordance — absent on
   * older workers, so readers must treat missing as false.
   */
  devtools?: { allow_public_tickets?: boolean };
}

export type { DevtoolsCapabilities } from "../devtools-contract/capabilities";

/**
 * The result of `universe(name).assign()` — the visitor's standing in a universe.
 * A universe is a mutual-exclusion pool, so the visitor lands in **at most one**
 * experiment. Never throws: an un-enrolled visitor still resolves `get()` to the
 * universe defaults (or your fallback). `assign()` auto-logs one exposure when
 * enrolled (subject to `disableAutoExposure`).
 */
export interface Assignment<P = Record<string, unknown>> {
  /** The experiment the visitor landed in, or `null` when not enrolled. */
  readonly name: string | null;
  /** The assigned variant/group name, or `null` when not enrolled. */
  readonly group: string | null;
  /** True iff the visitor is enrolled in an experiment in this universe. */
  readonly enrolled: boolean;
  /**
   * Read a resolved param: variant override ?? universe default ?? `fallback`.
   *
   * Supply the universe's param shape at the `universe()` call to get typed
   * fields and autocompleted names — `universe<{ button_color: string }>("checkout")`
   * makes `.get("button_color")` a `string | undefined` and rejects a typo.
   * Without a shape the field is any `string` and the value is `unknown`,
   * exactly as before.
   */
  get<K extends keyof P & string>(field: K, fallback?: P[K]): P[K] | undefined;
}

class AssignmentImpl implements Assignment {
  constructor(
    readonly name: string | null,
    readonly group: string | null,
    private readonly params: Record<string, unknown>,
  ) {}
  get enrolled(): boolean {
    return this.group !== null;
  }
  get<T = unknown>(field: string, fallback?: T): T | undefined {
    const v = this.params[field];
    return v === undefined ? fallback : (v as T);
  }
}

/** One persisted sticky assignment: group + 8-char salt prefix (reshuffle key). */
interface StickyCookieEntry {
  g: string;
  s: string;
}

// ---- Non-DOM runtime safety (React Native, etc.) ----
//
// React Native (and some server runtimes) define a global `window` that === the
// global object but expose NO DOM APIs on it: `window.addEventListener` is
// undefined and `document` / `localStorage` / `sessionStorage` / `document.cookie`
// simply don't exist. Using `typeof window !== "undefined"` as a "we're in a real
// browser" proxy therefore throws under React Native. These helpers gate on the
// actual capability so the browser build degrades gracefully — evaluation,
// `track()`, exposure logging and `see()` all still work over `fetch`; only the
// DOM-only extras (lifecycle listeners, cookie/storage persistence, devtools
// hotkey, loader-driven i18n events) are skipped when there is no DOM.

/** True only in a real DOM environment with event wiring (false under React Native). */
function hasDomEvents(): boolean {
  return typeof window !== "undefined" && typeof window.addEventListener === "function";
}

/** `window.addEventListener`, a no-op when the runtime has no DOM (React Native). */
function onWindow(
  type: string,
  handler: EventListenerOrEventListenerObject,
  opts?: boolean | AddEventListenerOptions,
): void {
  try {
    if (hasDomEvents()) window.addEventListener(type, handler, opts);
  } catch {}
}

/** `document.addEventListener`, a no-op when there is no DOM (React Native). */
function onDocument(
  type: string,
  handler: EventListenerOrEventListenerObject,
  opts?: boolean | AddEventListenerOptions,
): void {
  try {
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener(type, handler, opts);
    }
  } catch {}
}

/** `window.dispatchEvent(new CustomEvent(type))`, a no-op when there is no DOM.
 *  React Native's bare `window` has neither `dispatchEvent` nor `CustomEvent`,
 *  so both are feature-detected — dispatching a state-change event that only the
 *  browser devtools/framework adapters listen for is meaningless off-DOM. */
function dispatchWindow(type: string): void {
  try {
    if (
      hasDomEvents() &&
      typeof window.dispatchEvent === "function" &&
      typeof CustomEvent === "function"
    ) {
      window.dispatchEvent(new CustomEvent(type));
    }
  } catch {}
}

// ---- EventBuffer ----

const FLUSH_INTERVAL_MS = 5_000;
const MAX_BUFFER = 100;
const ANON_ID_KEY = "__se_anon_id";
const SEEN_KEY = "__se_seen";
const PENDING_ALIAS_KEY = "__se_pending_alias";

interface RawEvent {
  type: "exposure" | "metric" | "identify";
  experiment?: string;
  group?: string;
  user_id?: string;
  anonymous_id?: string;
  event_name?: string;
  value?: number;
  properties?: Record<string, unknown>;
  ts: number;
}

class EventBuffer {
  private queue: RawEvent[] = [];
  private exposureSeen = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly collectUrl: string,
    private readonly sdkKey: string,
  ) {
    if (typeof window !== "undefined") {
      // Timers exist in every runtime (browser, React Native, Node). The DOM
      // lifecycle listeners only bind where a DOM is actually present — under
      // React Native `window` exists but `window.addEventListener` / `document`
      // do not, so these no-op instead of throwing.
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
      onWindow("beforeunload", () => this.flush());
      onDocument("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.flush(true);
      });
      // Reload dedup set from sessionStorage on init (absent under React Native)
      try {
        const stored = sessionStorage.getItem(SEEN_KEY);
        if (stored) this.exposureSeen = new Set(JSON.parse(stored) as string[]);
      } catch {}
    }
  }

  destroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** True once this visitor has been exposed to ≥1 experiment (this tab or a
   *  prior page in the session — the dedup set persists in sessionStorage).
   *  Gates auto-metric emission: vitals from non-participants are never read
   *  by the analysis pipeline and would be pure AE write cost (see cost.md). */
  hasExposures(): boolean {
    return this.exposureSeen.size > 0;
  }

  pushExposure(experiment: string, group: string, userId: string, anonId: string): void {
    const key = `${userId || anonId}:${experiment}`;
    if (this.exposureSeen.has(key)) return;
    this.exposureSeen.add(key);
    try {
      sessionStorage.setItem(SEEN_KEY, JSON.stringify([...this.exposureSeen]));
    } catch {}
    this.enqueue({
      type: "exposure",
      experiment,
      group,
      user_id: userId,
      anonymous_id: anonId,
      ts: Date.now(),
    });
  }

  pushMetric(
    eventName: string,
    userId: string,
    anonId: string,
    props?: Record<string, unknown>,
  ): void {
    this.enqueue({
      type: "metric",
      event_name: eventName,
      user_id: userId,
      anonymous_id: anonId,
      ts: Date.now(),
      ...(props ? { properties: props } : {}),
    });
  }

  async alias(anonymousId: string, userId: string): Promise<void> {
    const record = { anonymousId, userId, ts: Date.now() };
    try {
      localStorage.setItem(PENDING_ALIAS_KEY, JSON.stringify(record));
    } catch {}
    await this.flushAsync();
    await this._sendAlias(anonymousId, userId);
    try {
      localStorage.removeItem(PENDING_ALIAS_KEY);
    } catch {}
  }

  async flushPendingAlias(): Promise<void> {
    try {
      const raw = localStorage.getItem(PENDING_ALIAS_KEY);
      if (!raw) return;
      const record = JSON.parse(raw) as { anonymousId: string; userId: string; ts: number };
      if (Date.now() - record.ts > 7 * 86_400_000) {
        localStorage.removeItem(PENDING_ALIAS_KEY);
        return;
      }
      await this._sendAlias(record.anonymousId, record.userId);
      localStorage.removeItem(PENDING_ALIAS_KEY);
    } catch {}
  }

  private async _sendAlias(anonymousId: string, userId: string): Promise<void> {
    this.enqueue({ type: "identify", anonymous_id: anonymousId, user_id: userId, ts: Date.now() });
    await this.flushAsync();
  }

  private enqueue(ev: RawEvent): void {
    this.queue.push(ev);
    if (this.queue.length >= MAX_BUFFER) this.flush();
  }

  flush(useBeacon = false): void {
    if (!this.queue.length) return;
    const batch = this.queue.splice(0);
    this.send(batch, useBeacon);
  }

  /**
   * Bypass the 5s queue and ship events immediately — used by see() error
   * reporting so occurrences land near-real-time and survive page unload.
   * Beacon-first (fire-and-forget, unload-safe), keepalive fetch fallback.
   */
  sendNow(events: Array<RawEvent | SeeErrorEvent>): void {
    this.send(events, true);
  }

  private send(batch: Array<RawEvent | SeeErrorEvent>, useBeacon: boolean): void {
    if (useBeacon && typeof navigator !== "undefined" && navigator.sendBeacon) {
      // text/plain avoids CORS preflight on mobile Safari. sendBeacon can't set
      // the X-SDK-Key header, so carry the key in the body as `k` — the
      // /collect endpoint reads it as a fallback when the header is absent.
      const beaconBody = JSON.stringify({ k: this.sdkKey, events: batch });
      try {
        if (navigator.sendBeacon(this.collectUrl, new Blob([beaconBody], { type: "text/plain" })))
          return;
      } catch {
        /* fall through to fetch */
      }
    }
    fetch(this.collectUrl, {
      method: "POST",
      headers: { "X-SDK-Key": this.sdkKey, "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch }),
      keepalive: true,
    }).catch(() => {});
  }

  async flushAsync(): Promise<void> {
    if (!this.queue.length) return;
    const batch = this.queue.splice(0);
    const body = JSON.stringify({ events: batch });
    await fetch(this.collectUrl, {
      method: "POST",
      headers: { "X-SDK-Key": this.sdkKey, "Content-Type": "application/json" },
      body,
    }).catch(() => {});
  }
}

// ---- Auto-guardrails ----

export interface AutoCollectGroups {
  vitals: boolean;
  errors: boolean;
  engagement: boolean;
}

/** True when `rawUrl` resolves to the page's own origin (relative URLs included). */
export function sameOrigin(rawUrl: string): boolean {
  if (typeof location === "undefined") return false;
  try {
    return new URL(rawUrl, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * Return a new `fetch` args tuple with `X-SE-Correlation` added, preserving any
 * existing headers across all three arg shapes (string / URL / Request). Never
 * mutates the caller's objects. Best-effort: on any failure the original args
 * pass through unchanged (correlation is optional, never breaks the fetch).
 *
 * Generic over the tuple (not `Parameters<typeof fetch>`) because DOM's and
 * react-native's global fetch signatures differ — pinning either breaks the
 * other's type-check when both libs are in the program (the RN devtools entry).
 */
export function injectCorrelationHeader<A extends [unknown, (RequestInit | undefined)?]>(
  args: A,
  corr: string,
): A {
  try {
    const input = args[0];
    if (typeof Request !== "undefined" && input instanceof Request) {
      const headers = new Headers(input.headers);
      headers.set("X-SE-Correlation", corr);
      return [new Request(input, { headers }), ...args.slice(1)] as A;
    }
    const init = { ...(args[1] ?? {}) };
    const headers = new Headers(init.headers ?? undefined);
    headers.set("X-SE-Correlation", corr);
    init.headers = headers;
    return [input, init] as unknown as A;
  } catch {
    return args;
  }
}

const XHR_PATCHED_SYM = Symbol.for("@shipeasy/sdk:xhr-correlated");

/**
 * Instrument `XMLHttpRequest` for the same cross-network correlation the fetch
 * wrapper does, so XHR-based clients (axios's default adapter, superagent,
 * jQuery.ajax…) are covered too. On a same-origin request we mint a token,
 * send it on the `X-SE-Correlation` header, and — on a terminal failure —
 * stamp it on the `XMLHttpRequest` instance. That instance is exactly what a
 * wrapping error exposes as `.request` / `.response.request`, so app code that
 * catches the failure and reports it with see() links across the wire (see
 * findCorrelation). Idempotent (guarded against double-patching) and fully
 * best-effort: any failure here leaves the request untouched.
 */
export function installXhrCorrelation(ignoreUrlPrefixes: string[]): void {
  if (typeof XMLHttpRequest === "undefined") return;
  const ctor = XMLHttpRequest as unknown as Record<symbol, unknown>;
  if (ctor[XHR_PATCHED_SYM]) return;
  try {
    Object.defineProperty(ctor, XHR_PATCHED_SYM, { value: true, configurable: true });
  } catch {
    /* frozen ctor — best effort */
  }

  const proto = XMLHttpRequest.prototype;
  const state = new WeakMap<XMLHttpRequest, string | undefined>();
  const origOpen = proto.open;
  const origSend = proto.send;

  proto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    try {
      const u = typeof url === "string" ? url : String(url);
      const ignored = ignoreUrlPrefixes.some((p) => p && u.startsWith(p));
      let corr: string | undefined;
      if (!ignored && sameOrigin(u) && typeof crypto !== "undefined" && crypto.randomUUID) {
        corr = crypto.randomUUID();
      }
      state.set(this, corr);
    } catch {
      /* best effort */
    }
    return (origOpen as (...a: unknown[]) => void).apply(this, [method, url, ...rest]);
  };

  proto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const corr = state.get(this);
    if (corr) {
      try {
        this.setRequestHeader("X-SE-Correlation", corr);
      } catch {
        /* header already sent / invalid state — best effort */
      }
      // `loadend` fires for success, error, abort, and timeout alike. Stamp
      // EVERY completed request, whatever its status: a GraphQL (or any
      // envelope-style) API reports a failed operation as HTTP 200 + errors[],
      // and the server exception behind it still carries this token. The stamp
      // only links when the server actually reported one for this request.
      this.addEventListener("loadend", () => {
        try {
          markCorrelated(this, corr);
        } catch {
          /* best effort */
        }
      });
    }
    return (origSend as (b?: Document | XMLHttpRequestBodyInit | null) => void).apply(this, [body]);
  };
}

function installAutoGuardrails(
  buffer: EventBuffer,
  userId: string,
  anonId: string,
  groups: AutoCollectGroups,
  ignoreUrlPrefixes: string[],
  always = false,
): void {
  if (typeof window === "undefined" || typeof PerformanceObserver === "undefined") return;

  // Cost gate (cost.md §auto-guardrails — mandatory): only emit `__auto_*`
  // metric events for experiment participants. Non-participant vitals are
  // never read by the analysis pipeline and at scale are ~60% of AE write
  // cost. `autoCollect: { always: true }` opts into site-wide collection.
  // EXCEPTION: `__auto_abandoned` stays unconditional — it fires precisely
  // when the user leaves before exposures could be recorded; the analysis
  // post-exposure filter attributes it correctly.
  const shouldEmit = () => always || buffer.hasExposures();

  let lcp: number | null = null;
  let inp: number | null = null;
  let clsBad = false;
  let navTimingFlushed = false;

  if (groups.vitals) {
    try {
      const lcpObs = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        if (entries.length)
          lcp = (entries[entries.length - 1] as PerformanceEntry & { startTime: number }).startTime;
      });
      lcpObs.observe({ type: "largest-contentful-paint", buffered: true });
    } catch {}

    try {
      const inpObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const dur = (e as PerformanceEntry & { duration: number }).duration ?? 0;
          if (inp === null || dur > inp) inp = dur;
        }
      });
      inpObs.observe({
        type: "event",
        buffered: true,
        durationThreshold: 16,
      } as PerformanceObserverInit);
    } catch {}

    try {
      const clsObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if ((e as PerformanceEntry & { value: number }).value > 0.1) clsBad = true;
        }
      });
      clsObs.observe({ type: "layout-shift", buffered: true });
    } catch {}
  }

  // ---- Errors: cross-network correlation only (no auto-report). ----
  // Neither wrapper mints issues of its own. A bare "request to /x failed with a
  // server error" names the transport, not what broke for the user, so it's
  // unactionable — code that knows the consequence reports it with see() at the
  // catch site. All this does is thread a per-request correlation token so that,
  // WHEN app code reports the failure, its see() links to the server-side issue
  // for the same request across the wire. We patch BOTH transports so it works
  // regardless of the app's HTTP client: `fetch` (our generated client, native
  // callers) and `XMLHttpRequest` (axios's default adapter, superagent,
  // jQuery.ajax, and every other XHR-based library).
  if (groups.errors) {
    installXhrCorrelation(ignoreUrlPrefixes);
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
      const url = typeof args[0] === "string" ? args[0] : (args[0] as Request | URL).toString();
      // Never touch the SDK's own collector/telemetry requests.
      const ignored = ignoreUrlPrefixes.some((p) => p && url.startsWith(p));
      // Per-request correlation token, SAME-ORIGIN ONLY. Sent up on the request
      // header so a server boundary that reports an error for this request can
      // echo it; the backend joins the two issues by it. Cross-origin is skipped
      // on purpose — a custom header would force a CORS preflight on otherwise-
      // simple third-party fetches and break them.
      let corr: string | undefined;
      if (!ignored && sameOrigin(url) && typeof crypto !== "undefined" && crypto.randomUUID) {
        corr = crypto.randomUUID();
        args = injectCorrelationHeader(args, corr);
      }
      let res: Response;
      try {
        // apply() through a loose view: DOM's and react-native's global fetch
        // param tuples differ, and this wrapper must type-check under both.
        res = await (origFetch as (...a: typeof args) => Promise<Response>).apply(this, args);
      } catch (err) {
        // Network-level failure (offline, DNS, CORS, abort) — never reaches a
        // status. Stamp the token on the thrown error so app code that catches
        // it and reports a real consequence via see() links to any server
        // occurrence for the same request (see markCorrelated / findCorrelation).
        if (!ignored && corr && !isExpected(err)) markCorrelated(err, corr);
        throw err;
      }
      // fetch RETURNS (never throws) on any HTTP status, so stamp the Response.
      // Every status, not just 5xx: a GraphQL (or any envelope-style) API
      // answers a failed operation with HTTP 200 + errors[], and the server
      // exception behind it carries this same token. A fetcher that throws
      // `new Error(msg, { cause: res })` then links via findCorrelation walking
      // the .cause chain; the stamp is inert unless the server reported too.
      if (!ignored && corr) markCorrelated(res, corr);
      return res;
    };
  }

  // ---- Navigation timing & paint (page_load, ttfb, fp, fcp, dom_ready). ----
  // These are part of the vitals group. Available at the `load` event; we
  // delay one tick so `loadEventEnd` is populated. Safe to call multiple
  // times — guarded.
  const flushNavTiming = () => {
    if (navTimingFlushed) return;
    if (!groups.vitals) {
      navTimingFlushed = true;
      return;
    }
    // Not in an experiment (yet): don't mark flushed — exposure may land
    // before the next flush point (route change / hide) and we still want
    // one nav-timing emission for the page.
    if (!shouldEmit()) return;
    navTimingFlushed = true;
    try {
      const navList = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
      const nav = navList[0];
      if (nav) {
        const start = nav.startTime ?? 0;
        if (nav.loadEventEnd > 0) {
          buffer.pushMetric("__auto_page_load", userId, anonId, {
            value: nav.loadEventEnd - start,
          });
        }
        if (nav.responseStart > 0) {
          buffer.pushMetric("__auto_ttfb", userId, anonId, {
            value: nav.responseStart - start,
          });
        }
        if (nav.domContentLoadedEventEnd > 0) {
          buffer.pushMetric("__auto_dom_ready", userId, anonId, {
            value: nav.domContentLoadedEventEnd - start,
          });
        }
      }
      const paints = performance.getEntriesByType("paint");
      for (const p of paints) {
        if (p.name === "first-paint") {
          buffer.pushMetric("__auto_fp", userId, anonId, { value: p.startTime });
        } else if (p.name === "first-contentful-paint") {
          buffer.pushMetric("__auto_fcp", userId, anonId, { value: p.startTime });
        }
      }
    } catch {}
  };

  // Session activity heartbeat — emits once per page load and again every
  // time the tab returns to the foreground after being hidden long enough
  // to look like a separate session. Drives D1/D7/D30 retention metrics.
  // Per-event, not per-tab: the dashboard counts unique users per day,
  // so even one emit per session is enough to mark the user active.
  if (groups.engagement) {
    try {
      if (shouldEmit()) buffer.pushMetric("__auto_session_active", userId, anonId, { value: 1 });
    } catch {}
    let lastEmit = Date.now();
    const SESSION_GAP_MS = 30 * 60 * 1000; // 30m of hidden → new session
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastEmit < SESSION_GAP_MS) return;
      if (!shouldEmit()) return;
      try {
        buffer.pushMetric("__auto_session_active", userId, anonId, { value: 1 });
        lastEmit = Date.now();
      } catch {}
    });
  }

  // Need a hide handler if any group emits something on hide. Vitals emit
  // LCP/INP/CLS/nav-timing; engagement emits the abandonment binary.
  const needHide = groups.vitals || groups.engagement;
  if (needHide) {
    if (document.readyState === "complete") {
      setTimeout(flushNavTiming, 0);
    } else {
      window.addEventListener(
        "load",
        () => {
          setTimeout(flushNavTiming, 0);
        },
        { once: true },
      );
    }

    const flushOnHide = () => {
      flushNavTiming();
      if (groups.vitals && shouldEmit()) {
        if (lcp !== null) buffer.pushMetric("__auto_lcp", userId, anonId, { value: lcp });
        if (inp !== null) buffer.pushMetric("__auto_inp", userId, anonId, { value: inp });
        if (clsBad) buffer.pushMetric("__auto_cls_binary", userId, anonId, { value: 1 });
      }
      if (groups.engagement) {
        // Unconditional by design — abandonment happens before exposures can
        // land; the analysis-side post-exposure filter handles attribution.
        const abandoned = lcp === null ? 1 : 0;
        buffer.pushMetric("__auto_abandoned", userId, anonId, { value: abandoned });
      }
      buffer.flush(true);
    };

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushOnHide();
    });
  }
}

// ---- Anonymous ID ----

function readAnonCookie(): string | null {
  try {
    const m = ("; " + document.cookie).match(/; __se_anon_id=([^;]+)/);
    return m ? decodeURIComponent(m[1]!) : null;
  } catch {
    return null;
  }
}

function writeAnonCookie(id: string): void {
  try {
    const secure = location.protocol === "https:" ? ";secure" : "";
    document.cookie = `${ANON_ID_KEY}=${id};path=/;max-age=31536000;samesite=lax${secure}`;
  } catch {}
}

// ---- Sticky bucketing cookie (doc 20 §2) ----
// First-party cookie so SSR server eval and the browser agree on one sticky
// state (same rationale as __se_anon_id). Value is compact JSON
// { "<exp>": { "g": "<group>", "s": "<salt8>" } }; 1y, Lax, Secure on HTTPS,
// NOT HttpOnly (the browser SDK reads it). ~4 KB ceiling ⇒ ≈50-experiment soft
// cap; over-cap we keep what we have (the server simply sees fewer entries).
const STICKY_COOKIE = "__se_sticky";
const STICKY_MAX_BYTES = 3800;

function readStickyCookie(): Record<string, StickyCookieEntry> {
  try {
    const m = ("; " + document.cookie).match(/; __se_sticky=([^;]+)/);
    if (!m) return {};
    const parsed = JSON.parse(decodeURIComponent(m[1]!)) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StickyCookieEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && typeof (v as StickyCookieEntry).g === "string") {
        out[k] = { g: (v as StickyCookieEntry).g, s: String((v as StickyCookieEntry).s ?? "") };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStickyCookie(map: Record<string, StickyCookieEntry>): void {
  try {
    let json = JSON.stringify(map);
    // Stay under the byte ceiling: drop entries until it fits (oldest-insertion
    // first via key order). Over-cap the server reads fewer entries — accepted.
    if (json.length > STICKY_MAX_BYTES) {
      const entries = Object.entries(map);
      while (entries.length > 0 && JSON.stringify(Object.fromEntries(entries)).length > STICKY_MAX_BYTES) {
        entries.shift();
      }
      json = JSON.stringify(Object.fromEntries(entries));
    }
    const secure = location.protocol === "https:" ? ";secure" : "";
    document.cookie = `${STICKY_COOKIE}=${encodeURIComponent(json)};path=/;max-age=31536000;samesite=lax${secure}`;
  } catch {}
}

function getOrCreateAnonId(): string {
  // Precedence is deliberate. The cookie is the id the SERVER bucketed against
  // this request (set by edge middleware or the SSR bootstrap script), so
  // adopting it makes the browser bucket identically at any rollout %. The
  // bootstrap payload carries the same id as a belt-and-suspenders fallback;
  // localStorage is the legacy store. We mirror the resolved id into BOTH the
  // cookie and localStorage so every future read — and the server — agree.
  // Cookie name + format are a cross-SDK contract: experiment-platform/18-identity-bucketing.md.
  let id: string | null = readAnonCookie();
  if (!id && typeof window !== "undefined") {
    // getBootstrap() also reads the se-bootstrap.js tag attributes directly, so
    // the anon id is available even before the external loader runs / sets the
    // cookie.
    id = (getBootstrap() as { anonId?: string } | null)?.anonId ?? null;
  }
  if (!id) {
    try {
      id = localStorage.getItem(ANON_ID_KEY);
    } catch {}
  }
  if (!id) {
    id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `anon_${Math.random().toString(36).slice(2)}`;
  }
  try {
    localStorage.setItem(ANON_ID_KEY, id);
  } catch {}
  writeAnonCookie(id);
  return id;
}

// ---- Engine ----

export type EngineEnv = "dev" | "staging" | "prod";

/**
 * A pluggable persistence backend for the anonymous id. Primarily for non-DOM
 * runtimes (React Native / Expo) where there is no cookie or `localStorage`, so
 * the anon id would otherwise regenerate every app launch and re-bucket the
 * visitor. Point it at `@react-native-async-storage/async-storage` (or any
 * store) and the SDK hydrates a stable id before the first `/sdk/evaluate`:
 *
 * ```ts
 * import AsyncStorage from "@react-native-async-storage/async-storage";
 * configure({
 *   clientKey: "...",
 *   anonymousStore: {
 *     get: (k) => AsyncStorage.getItem(k),
 *     set: (k, v) => AsyncStorage.setItem(k, v),
 *     remove: (k) => AsyncStorage.removeItem(k),
 *   },
 * });
 * ```
 *
 * Methods may be sync or async — the SDK awaits either. Any thrown error is
 * swallowed (the in-memory id is used as a fallback).
 */
export interface AnonymousStore {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
  remove(key: string): void | Promise<void>;
}

export interface EngineOptions {
  sdkKey: string;
  baseUrl?: string;
  /**
   * Cookie `Domain` for the override cookies (`se_ov`, `se_ov_dev`), e.g.
   * `".example.com"`, so an API on a sibling subdomain sees them. Default:
   * auto-detected (broadest domain the browser accepts; host-only on localhost
   * / IPs).
   */
  overrideCookieDomain?: string;
  autoGuardrails?: boolean;
  /**
   * Per-group enablement for auto-collected metrics. When set, overrides the
   * blanket `autoGuardrails` flag for the specific groups listed. Any group
   * not present in the object falls back to `autoGuardrails` (defaulting to
   * true when `autoGuardrails` is true).
   */
  autoGuardrailGroups?: Partial<AutoCollectGroups>;
  /**
   * Emit `__auto_*` metric events for ALL visitors, not just experiment
   * participants. Default false: auto-metrics are gated on the visitor having
   * seen ≥1 experiment exposure (the only data the analysis pipeline reads;
   * ungated emission is pure AE write cost at scale — see cost.md).
   */
  autoCollectAlways?: boolean;
  /** Which published env to read values from. Defaults to "prod". */
  env?: EngineEnv;
  /**
   * Master network switch — when `false`, the browser SDK makes NO outbound
   * requests at all: identify()/init never call /sdk/evaluate (getters read code
   * defaults / overrides), track() and exposure logging are no-ops, usage
   * telemetry is off, and SDK-internal error self-monitoring is off.
   *
   * DEFAULT is environment-derived (see {@link isProductionEnv}): ON in
   * production, OFF everywhere else. In the browser there is usually no native
   * `NODE_ENV`, so production is taken from the `env` option above (default
   * `"prod"`) — meaning it defaults ON. Pass `false` (or set `env: "dev"`) to
   * keep a local build quiet.
   */
  isNetworkEnabled?: boolean;
  /**
   * Per-evaluation usage telemetry ("tracking") — each getFlag/getConfig/
   * getExperiment/getKillswitch call fires one fire-and-forget sendBeacon so
   * usage is counted by Cloudflare's native per-path analytics.
   *
   * DEFAULT is environment-derived: ON in production, OFF everywhere else (same
   * inference as {@link isNetworkEnabled}). Pass `true` to force it off, `false`
   * to force it on. Forced off whenever `isNetworkEnabled` is false.
   */
  disableTelemetry?: boolean;
  /** Override the telemetry beacon host. Defaults to {@link DEFAULT_TELEMETRY_URL}. */
  telemetryUrl?: string;
  /**
   * How chatty the SDK is on `console` when it catches an error internally.
   * Every public runtime method (getFlag/getConfig/getExperiment/getKillswitch/
   * track/logExposure/see) fails silently — returning a safe default instead of
   * throwing — and surfaces the swallowed error through this level. Ordering:
   * `silent` < `error` < `warn` < `info` < `debug`. Defaults to `"warn"`.
   */
  logLevel?: LogLevel;
  /**
   * Opt out of SDK-internal error self-monitoring. When one of the SDK's own
   * last-resort guards catches an internal failure (an "on our end" bug), the
   * SDK reports it to Shipeasy's own project so we can track SDK bugs across
   * apps — never to your project. ON by default; forced off in test mode. Pass
   * `true` to disable.
   */
  disableInternalErrorReporting?: boolean;
  /**
   * Suppress automatic exposure logging in `getExperiment` (Statsig's
   * `disableExposureLogging`). Default false — reading an enrolled variant
   * auto-logs a deduped exposure. When true, no exposure fires unless you call
   * `logExposure(name)` yourself, or pass `{ logExposure: true }` per call.
   */
  disableAutoExposure?: boolean;
  /**
   * Attribute names usable for targeting but never persisted in analytics
   * (LD/Statsig `privateAttributes`). They are sent to `/sdk/evaluate` under
   * `private_attributes` so the edge can evaluate with them (unavoidable —
   * the edge evaluates), but the worker never stores them, and the listed keys
   * are stripped from any `track(props)` payload.
   */
  privateAttributes?: string[];
  /**
   * Sticky bucketing (doc 20 §2). ON by default in the browser: a unit's
   * first-assigned variant is locked in the `__se_sticky` cookie so changing an
   * experiment's allocation % or group weights never silently re-buckets
   * enrolled users. Changing the experiment salt is the deliberate reshuffle
   * lever. Pass `false` to opt out (pure deterministic eval).
   */
  stickyBucketing?: boolean;
  /**
   * Pluggable persistence for the anonymous id (React Native / Expo, or any
   * runtime without a cookie / `localStorage`). When set, the SDK hydrates the
   * stored id before the first `/sdk/evaluate` so bucketing stays stable across
   * app launches; on a fresh device it persists the freshly-minted id. See
   * {@link AnonymousStore}.
   */
  anonymousStore?: AnonymousStore;
  /**
   * Test mode — no network at all. identify()/init are no-ops (never call
   * /sdk/evaluate), track() is a no-op, telemetry is forced off, and the client
   * starts "ready" with an empty eval result. Prefer the
   * {@link Engine.forTesting} factory over passing this directly.
   */
  testMode?: boolean;
}

/**
 * Browser context auto-collected on every identify() so gate rules can
 * target by locale, timezone, path, etc. without callers having to wire
 * each attribute manually. Caller-supplied attrs always win — these are
 * spread first.
 */
/**
 * True when `user` claims nothing that differs from the server-adopted identity
 * `seed` — every field the caller passed equals the seed's (an equal or subset
 * identity matches; the server having *extra* context is fine). A caller field
 * that differs, or a NEW field the seed lacks, is genuine information the server
 * didn't evaluate against → not a match → re-evaluate. Auto-collected attrs are
 * never in the caller's `user`, so they don't affect this.
 */
function identityMatches(user: User, seed: User): boolean {
  for (const [k, v] of Object.entries(user)) {
    if (v === undefined) continue;
    if (JSON.stringify(seed[k]) !== JSON.stringify(v)) return false;
  }
  return true;
}

function collectBrowserAttrs(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  const attrs: Record<string, unknown> = {};
  try {
    if (typeof navigator !== "undefined" && navigator.language) attrs.locale = navigator.language;
  } catch {}
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) attrs.timezone = tz;
  } catch {}
  try {
    if (document.referrer) attrs.referrer = document.referrer;
  } catch {}
  try {
    attrs.path = window.location.pathname;
  } catch {}
  try {
    if (window.screen) {
      attrs.screen_width = window.screen.width;
      attrs.screen_height = window.screen.height;
    }
  } catch {}
  try {
    if (typeof navigator !== "undefined" && typeof navigator.userAgent === "string") {
      attrs.user_agent = navigator.userAgent;
    }
  } catch {}
  return attrs;
}

/**
 * Auto-collected debugging environment for see() error reports — a curated,
 * non-PII snapshot of the browser/OS/device that ships under namespaced
 * `env.*` keys in the report's extras (merged below the developer's own keys).
 *
 * Deliberately bounded: derived browser/OS *names*, device class, viewport,
 * screen, language, timezone, connection class, online flag, and coarse
 * hardware (cores, GB memory). NO raw UA string, canvas/font fingerprint,
 * plugin list, or precise identifiers — enough to debug, not to track.
 */
function collectSeeEnv(): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (typeof navigator === "undefined") return out;
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string };
    userAgentData?: { mobile?: boolean; platform?: string };
  };
  const ua = typeof nav.userAgent === "string" ? nav.userAgent : "";

  const browser = parseUaBrowser(ua);
  if (browser) out["env.browser"] = browser;
  const os = parseUaOs(ua) ?? nav.userAgentData?.platform;
  if (os) out["env.os"] = os;
  out["env.device"] =
    typeof nav.userAgentData?.mobile === "boolean"
      ? nav.userAgentData.mobile
        ? "mobile"
        : "desktop"
      : /iPad|Tablet/.test(ua)
        ? "tablet"
        : /Mobi|iPhone|Android.*Mobile/.test(ua)
          ? "mobile"
          : "desktop";

  try {
    if (nav.language) out["env.lang"] = nav.language;
  } catch {}
  try {
    if (typeof nav.onLine === "boolean") out["env.online"] = nav.onLine;
  } catch {}
  try {
    if (typeof nav.hardwareConcurrency === "number") out["env.cores"] = nav.hardwareConcurrency;
  } catch {}
  try {
    if (typeof nav.deviceMemory === "number") out["env.memory_gb"] = nav.deviceMemory;
  } catch {}
  try {
    const et = nav.connection?.effectiveType;
    if (et) out["env.connection"] = et;
  } catch {}
  try {
    if (typeof window !== "undefined" && window.innerWidth && window.innerHeight) {
      out["env.viewport"] = `${window.innerWidth}×${window.innerHeight}`;
    }
    if (typeof window !== "undefined" && typeof window.devicePixelRatio === "number") {
      out["env.dpr"] = window.devicePixelRatio;
    }
    if (typeof screen !== "undefined" && screen.width && screen.height) {
      out["env.screen"] = `${screen.width}×${screen.height}`;
    }
  } catch {}
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) out["env.tz"] = tz;
  } catch {}
  return out;
}

/** Best-effort "<Name> <major>" from a UA string. Order matters (Edge before Chrome). */
function parseUaBrowser(ua: string): string | undefined {
  const tests: Array<[RegExp, string]> = [
    [/Edg(?:A|iOS)?\/(\d+)/, "Edge"],
    [/(?:OPR|Opera)\/(\d+)/, "Opera"],
    [/(?:Firefox|FxiOS)\/(\d+)/, "Firefox"],
    [/(?:Chrome|CriOS)\/(\d+)/, "Chrome"],
    [/Version\/(\d+)[.\d]* (?:Mobile.*)?Safari/, "Safari"],
  ];
  for (const [re, name] of tests) {
    const m = re.exec(ua);
    if (m) return `${name} ${m[1]}`;
  }
  return undefined;
}

/** Best-effort OS name (+ major version where cheap) from a UA string. */
function parseUaOs(ua: string): string | undefined {
  if (/Windows NT 10/.test(ua)) return "Windows 10/11";
  if (/Windows NT/.test(ua)) return "Windows";
  let m = /Mac OS X (\d+)[._](\d+)/.exec(ua);
  if (m) return `macOS ${m[1]}.${m[2]}`;
  if (/Macintosh/.test(ua)) return "macOS";
  m = /Android (\d+)/.exec(ua);
  if (m) return `Android ${m[1]}`;
  m = /(?:iPhone|iPad)[^)]* OS (\d+)/.exec(ua);
  if (m) return `iOS ${m[1]}`;
  if (/Linux/.test(ua)) return "Linux";
  return undefined;
}

/**
 * Read `?se_exp_<name>=<group>` (and legacy `?se-exp-<name>=…`) URL params
 * and project them into the wire shape `/sdk/evaluate` expects. The worker
 * trusts these and bypasses normal allocation for the named experiments.
 */
function readExperimentOverridesFromUrl(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const out: Record<string, string> = {};
  try {
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of params) {
      if (!v || v === "default" || v === "none") continue;
      if (k.startsWith("se_exp_")) out[k.slice("se_exp_".length)] = v;
      else if (k.startsWith("se-exp-")) out[k.slice("se-exp-".length)] = v;
    }
  } catch {}
  return out;
}

export class Engine {
  private readonly sdkKey: string;
  private readonly baseUrl: string;
  private readonly autoGuardrails: boolean;
  private readonly autoGuardrailGroups: AutoCollectGroups;
  private readonly autoCollectAlways: boolean;
  private readonly disableAutoExposure: boolean;
  private readonly privateAttributes: readonly string[];
  private readonly stickyBucketing: boolean;
  private readonly env: EngineEnv;
  private evalResult: EvalResponse | null = null;
  private anonId: string;
  // Resolves once a caller-supplied anonymousStore has been consulted (persisted
  // id adopted, or the minted id written back). identify() awaits it so the
  // stable id is settled before the first /sdk/evaluate. null when no store.
  private anonReady: Promise<void> | null = null;
  private userId = "";
  private buffer: EventBuffer;
  private telemetry: Telemetry;
  private seeLimiter = new SeeLimiter();
  private guardrailsInstalled = false;
  private listeners = new Set<() => void>();
  private overrideListenerInstalled = false;
  // Monotonic counter so a later identify() always wins even if its /sdk/evaluate
  // response races and lands before an earlier in-flight call's response.
  private identifySeq = 0;
  // Test mode: built by `Engine.forTesting()`. When set, identify()
  // never fetches, track() is a no-op, telemetry is off, and the client is
  // already ready with an empty eval result.
  private readonly testMode: boolean;
  // Master network gate — false ⇒ the SDK never touches the network. Defaults to
  // environment-derived (prod-on), forced false by testMode.
  private readonly networkEnabled: boolean;
  // Convenience inverse of networkEnabled — the "no network at all" state every
  // /sdk/evaluate, /collect and telemetry gate keys on. testMode implies offline.
  private readonly offline: boolean;
  // Programmatic overrides (Statsig-style). Set on any client via
  // overrideFlag/overrideConfig/overrideExperiment; they win over BOTH the URL
  // overrides and the fetched eval result. Cleared by clearOverrides().
  private readonly flagOverrides = new Map<string, boolean>();
  private readonly configOverrides = new Map<string, unknown>();
  private readonly experimentOverrides = new Map<
    string,
    { group: string; params: Record<string, unknown> }
  >();
  private onOverrideChange = () => {
    this.installBridge();
    this.notify();
  };
  // Last identify() payload (caller fields ⊕ auto-collected attrs) — surfaced
  // to the devtools User panel through the bridges. Never sent anywhere else.
  private lastUser: Record<string, unknown> | null = null;
  // The identity the SERVER evaluated against (from the bootstrap `data-user`),
  // adopted at construction. Two jobs: (1) seed `lastUser` so the devtools User
  // panel shows the server's user from first paint, (2) let a later client
  // identify() reconcile idempotently — a call that matches this seed is a
  // no-op (the bootstrap already carries this user's flags), so there is no
  // redundant /sdk/evaluate and no anon→identified flip.
  private bootstrapUser: User | null = null;
  // Structured feed for the devtools Events panel (see ../devtools/bridge.ts).
  private readonly devtoolsEventListeners = new Set<(e: DevtoolsStateEvent) => void>();

  constructor(opts: EngineOptions) {
    // Apply the log level first so anything logged during construction (or the
    // auto-identify kicked off right after) honours the caller's preference.
    setLogLevel(opts.logLevel);
    this.sdkKey = opts.sdkKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.shipeasy.ai").replace(/\/$/, "");
    this.env = opts.env ?? "prod";
    this.testMode = opts.testMode === true;
    // Environment-derived egress default: ON in prod, OFF elsewhere. In the
    // browser there's usually no native NODE_ENV, so `env` (default "prod") is
    // the signal. testMode always forces offline.
    const prod = isProductionEnv(this.env);
    setConfiguredCookieDomain(opts.overrideCookieDomain);
    syncDevOverrideCookie(opts.env);
    this.networkEnabled = this.testMode ? false : (opts.isNetworkEnabled ?? prod);
    this.offline = !this.networkEnabled;
    // Self-monitoring: SDK-internal errors caught by safeRun report to
    // Shipeasy's own project. Off when the network is disabled and when opted out.
    setInternalReportContext({
      side: "client",
      sdkVersion: version,
      enabled: this.networkEnabled && opts.disableInternalErrorReporting !== true,
    });
    // Auto web vitals + error capture defaults ON. Vitals/engagement emit
    // `__auto_*` metric events (the worker bypasses event-catalog validation
    // for those names); errors report into the errors primitive via the see()
    // path. Callers opt out by passing `autoGuardrails: false` or by
    // narrowing per-group via `autoGuardrailGroups`.
    this.autoGuardrails = opts.autoGuardrails !== false;
    this.autoCollectAlways = opts.autoCollectAlways === true;
    this.disableAutoExposure = opts.disableAutoExposure === true;
    this.privateAttributes = opts.privateAttributes ?? [];
    this.stickyBucketing = opts.stickyBucketing !== false;
    const g = opts.autoGuardrailGroups ?? {};
    this.autoGuardrailGroups = {
      vitals: g.vitals ?? this.autoGuardrails,
      errors: g.errors ?? this.autoGuardrails,
      engagement: g.engagement ?? this.autoGuardrails,
    };
    this.anonId = getOrCreateAnonId();
    // Adopt the server's identify() result off the bootstrap tag: show it as the
    // current user immediately, and remember it so a matching client identify()
    // short-circuits (see identify()). A `user_id` here means SSR already
    // bucketed as this user, so we take it as the current identity too.
    const bootUser = getBootstrap()?.user;
    if (bootUser && (bootUser.user_id || Object.keys(bootUser).length > 0)) {
      this.bootstrapUser = bootUser;
      this.lastUser = { ...bootUser };
      if (bootUser.user_id !== undefined) this.userId = bootUser.user_id;
    }
    // Optional pluggable anon-id persistence (React Native / non-DOM runtimes).
    // Kicked off now; identify() awaits it so bucketing uses the persisted id.
    if (opts.anonymousStore && !this.offline) {
      this.anonReady = this.hydrateAnonFromStore(opts.anonymousStore);
    }
    this.buffer = new EventBuffer(`${this.baseUrl}/collect`, this.sdkKey);
    this.telemetry = new Telemetry({
      endpoint: opts.telemetryUrl ?? DEFAULT_TELEMETRY_URL,
      sdkKey: this.sdkKey,
      side: "client",
      env: this.env,
      // Off when the network is disabled; otherwise honour an explicit
      // disableTelemetry, else default to prod-on (off outside production).
      disabled: this.offline || (opts.disableTelemetry ?? !prod),
    });
    if (this.offline) {
      // Start "ready" with an empty eval result so getters read from overrides /
      // code defaults without any /sdk/evaluate having happened.
      this.evalResult = { flags: {}, configs: {}, experiments: {}, killswitches: {} };
    } else {
      void this.buffer.flushPendingAlias();
    }
    // Publish the capabilities bridge on globalThis (works in RN too — no
    // window). The devtools overlays ship as separate bundles and read project
    // capabilities through this instead of importing the client (which would
    // inline a second Engine singleton). Last-constructed engine wins,
    // matching the `_client` singleton semantics.
    try {
      const bridge: CapabilitiesBridge = {
        get: () => this.devtoolsCapabilities,
        subscribe: (listener) => this.subscribe(listener),
      };
      (globalThis as Record<string, unknown>)[CAPABILITIES_BRIDGE_KEY] = bridge;
      (globalThis as Record<string, unknown>)[ENGINE_BRIDGE_KEY] = this.buildEngineBridge();
    } catch {
      /* publishing the bridge must never break construction */
    }
  }

  /**
   * The full devtools ⇄ engine accessor published on `globalThis` (see
   * ../devtools/bridge.ts). Overlays read live values, the identified user,
   * and the override store through it instead of importing this module —
   * which would inline a second, never-configured Engine into their bundle.
   * Overrides applied here take effect live (no reload), so the RN overlay
   * uses these instead of the web overlay's URL-param + reload store.
   */
  private buildEngineBridge(): DevtoolsEngineBridge {
    const overrideEvent = (subject: string, value: string) => {
      this.emitDevtoolsEvent("override", subject, value);
      this.onOverrideChange();
    };
    return {
      getFlag: (n) => this.getFlag(n),
      // Devtools reads assignments by experiment name straight off the eval
      // result (the public read path is universe-first; this is display-only).
      getExperiment: (n) => {
        const entry = this.evalResult?.experiments[n];
        return { inExperiment: entry?.inExperiment ?? false, group: entry?.group ?? "control" };
      },
      getConfig: (n) => this.getConfig(n),
      getUser: () => this.lastUser,
      identify: (user) => this.identify(user),
      getOverrides: (): DevtoolsOverridesSnapshot => ({
        flags: Object.fromEntries(this.flagOverrides),
        configs: Object.fromEntries(this.configOverrides),
        experiments: Object.fromEntries(
          Array.from(this.experimentOverrides, ([n, o]) => [n, o.group] as const),
        ),
      }),
      setFlagOverride: (n, v) => {
        this.overrideFlag(n, v);
        overrideEvent(`gate ${n}`, String(v));
      },
      setConfigOverride: (n, v) => {
        this.overrideConfig(n, v);
        overrideEvent(`config ${n}`, devtoolsEventValue(v));
      },
      setExperimentOverride: (n, group, params) => {
        // Layer the variant's own param overrides over the universe defaults so
        // a forced assignment delivers that variant's VALUES, not just the
        // defaults (assignUniverse spreads `{ ...defaults, ...params }`). The
        // overlay passes the chosen variant's params; omit → defaults only.
        this.overrideExperiment(n, group, params ?? {});
        overrideEvent(`experiment ${n}`, group);
      },
      removeOverride: (kind, name) => {
        if (kind === "flag") this.flagOverrides.delete(name);
        else if (kind === "config") this.configOverrides.delete(name);
        else this.experimentOverrides.delete(name);
        overrideEvent(`${kind === "flag" ? "gate" : kind} ${name}`, "restored");
      },
      clearOverrides: () => {
        this.clearOverrides();
        overrideEvent("overrides", "cleared");
      },
      subscribe: (listener) => this.subscribe(listener),
      onEvent: (listener) => {
        this.devtoolsEventListeners.add(listener);
        return () => {
          this.devtoolsEventListeners.delete(listener);
        };
      },
    };
  }

  private emitDevtoolsEvent(
    kind: DevtoolsStateEvent["kind"],
    subject: string,
    value: string,
  ): void {
    if (this.devtoolsEventListeners.size === 0) return;
    const event: DevtoolsStateEvent = { kind, subject, value, ts: Date.now() };
    for (const l of this.devtoolsEventListeners) {
      try {
        l(event);
      } catch (err) {
        logger.warn("[shipeasy] devtools event listener threw:", String(err));
      }
    }
  }

  /**
   * Consult the caller-supplied {@link AnonymousStore}: adopt a persisted id so
   * the visitor buckets identically across app launches, or persist the id just
   * minted by getOrCreateAnonId() on a fresh device. Best-effort — any store
   * failure leaves the in-memory id in place.
   */
  private async hydrateAnonFromStore(store: AnonymousStore): Promise<void> {
    try {
      const stored = await store.get(ANON_ID_KEY);
      if (typeof stored === "string" && stored) {
        this.anonId = stored;
      } else {
        await store.set(ANON_ID_KEY, this.anonId);
      }
    } catch {
      /* store failures are non-fatal — keep the in-memory id */
    }
  }

  /**
   * Build a no-network, immediately-usable browser client for tests
   * (Statsig-style). identify() is a no-op (never calls /sdk/evaluate), track()
   * is a no-op, telemetry is disabled, and the client is already ready — seed
   * every entity with overrideFlag/overrideConfig/overrideExperiment. No SDK
   * key required.
   *
   * ```ts
   * const client = Engine.forTesting();
   * client.overrideFlag("new_checkout", true);
   * client.getFlag("new_checkout"); // true
   * ```
   */
  static forTesting(opts?: Partial<EngineOptions>): Engine {
    return new Engine({
      sdkKey: "",
      autoGuardrails: false,
      ...opts,
      testMode: true,
    });
  }

  async identify(user: User): Promise<void> {
    if (this.offline) {
      // No-op — capture user_id for track()/exposure attribution, but never
      // hit /sdk/evaluate. Notify so subscribers settle.
      if (user.user_id !== undefined) this.userId = user.user_id;
      this.lastUser = { ...user };
      this.notify();
      return;
    }
    // Idempotent reconcile against the server's identity (adopted from the
    // bootstrap). When this call matches what the server already identified +
    // evaluated, there is nothing new to learn — skip /sdk/evaluate entirely
    // (the bootstrap already carries this user's flags) so there is no redundant
    // round-trip and no flip. Consumed once: after the first identify() the seed
    // is cleared so a genuine later change (new attrs, switched user) evaluates.
    if (this.bootstrapUser && identityMatches(user, this.bootstrapUser)) {
      this.bootstrapUser = null;
      if (user.user_id !== undefined) this.userId = user.user_id;
      this.lastUser = { ...collectBrowserAttrs(), anonymous_id: this.anonId, ...user };
      this.notify();
      return;
    }

    // Settle the persisted anon id (if an anonymousStore was supplied) before we
    // alias/evaluate, so the first bucketing round-trip uses the stable id.
    if (this.anonReady) {
      await this.anonReady;
      this.anonReady = null;
    }
    // Any genuine identify() supersedes the adopted seed — from here on a call is
    // a real change and must re-evaluate.
    this.bootstrapUser = null;
    const seq = ++this.identifySeq;
    const prevUserId = this.userId;
    // Override caller-supplied user fields onto whatever was set by previous
    // identify()s — last call wins. anonId is held separately and never
    // touched by this path, so it stays stable for the lifetime of the tab.
    if (user.user_id !== undefined) this.userId = user.user_id;

    // Stitch anonymous → identified user in analysis
    if (this.anonId && this.userId && this.userId !== prevUserId) {
      await this.buffer.alias(this.anonId, this.userId);
    }

    // Always include anonymous_id so the worker can hash users into rollouts /
    // universes even when the caller hasn't identified yet. Auto-collected
    // browser attrs (locale, timezone, path, screen, referrer, user_agent)
    // populate before caller-supplied fields, so callers always win.
    const userPayload: User = {
      ...collectBrowserAttrs(),
      anonymous_id: this.anonId,
      ...user,
    };
    this.lastUser = { ...userPayload };
    const res = await fetch(`${this.baseUrl}/sdk/evaluate?env=${this.env}`, {
      method: "POST",
      headers: { "X-SDK-Key": this.sdkKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        user: userPayload,
        experiment_overrides: readExperimentOverridesFromUrl(),
        // Private attributes still reach the edge for evaluation (unavoidable —
        // the edge evaluates), but the worker never persists them. See doc 20 §5.
        ...(this.privateAttributes.length > 0
          ? { private_attributes: [...this.privateAttributes] }
          : {}),
        // Sticky state round-trip: send the current cookie map; the worker
        // applies the sticky short-circuit and returns any new assignments.
        ...(this.stickyBucketing ? { sticky: readStickyCookie() } : {}),
      }),
    });
    if (!res.ok) throw new Error(`/sdk/evaluate returned ${res.status}`);
    const data = (await res.json()) as EvalResponse;
    // Drop stale responses: a newer identify() has already started and its
    // result will replace ours. Don't notify or install guardrails either,
    // so a single later identify never gets shadowed.
    if (seq !== this.identifySeq) return;
    this.evalResult = data;

    // Persist any new sticky assignments the worker made back to the cookie so
    // the next request (and SSR server eval) sees the same locked variants.
    if (this.stickyBucketing && data.sticky && Object.keys(data.sticky).length > 0) {
      writeStickyCookie({ ...readStickyCookie(), ...data.sticky });
    }

    const anyGroupOn =
      this.autoGuardrailGroups.vitals ||
      this.autoGuardrailGroups.errors ||
      this.autoGuardrailGroups.engagement;
    if (anyGroupOn && !this.guardrailsInstalled) {
      this.guardrailsInstalled = true;
      installAutoGuardrails(
        this.buffer,
        this.userId,
        this.anonId,
        this.autoGuardrailGroups,
        [`${this.baseUrl}/`, DEFAULT_TELEMETRY_URL],
        this.autoCollectAlways,
      );
    }
    this.emitDevtoolsEvent("evaluate", "identify", this.userId || "anonymous");
    this.notify();
  }

  /**
   * Report a structured error into the errors primitive. Flushes immediately
   * (beacon-first) — error occurrences are near-real-time, never queued behind
   * the 5s metric batch. Spam-guarded by a 30s dedup window + per-session cap.
   */
  reportError(
    problem: unknown,
    consequence: Consequence,
    extras?: SeeExtras,
    kind?: SeeKind,
    correlationId?: string,
  ): void {
    if (this.offline) return; // no-op when the network is disabled
    try {
      // Auto-collected env (env.* keys) goes first; the developer's own
      // .extras({…}) win on any collision and take priority in the key budget.
      const enriched: SeeExtras = { ...collectSeeEnv(), ...extras };
      const ev = buildSeeEvent(problem, consequence, enriched, {
        side: "client",
        sdkVersion: version,
        env: this.env,
        url: typeof window !== "undefined" && window.location ? window.location.href : undefined,
        userId: this.userId || undefined,
        anonId: this.anonId,
      }, kind, correlationId);
      if (!this.seeLimiter.shouldSend(ev)) return;
      this.buffer.sendNow([ev]);
    } catch {
      /* error reporting must never throw into product code */
    }
  }

  get ready(): boolean {
    return this.evalResult !== null;
  }

  /** Project devtools capabilities from the last eval, or `null` before the
   *  first eval lands. Reactive via {@link subscribe}. */
  get devtoolsCapabilities(): DevtoolsCapabilities | null {
    if (this.evalResult === null) return null;
    return { allowPublicTickets: this.evalResult.devtools?.allow_public_tickets === true };
  }

  private notify(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (err) {
        logger.warn("[shipeasy] subscriber threw:", String(err));
      }
    }
  }

  initFromBootstrap(data: EvalResponse): void {
    this.evalResult = data;
  }

  // ---- Local overrides (Statsig-style) ----
  //
  // Precedence (highest first): programmatic override (these methods) > URL
  // override (?se_gate_/?se_config_/?se_exp_) > fetched eval result. A
  // programmatic override is an explicit in-code decision, so it wins over the
  // ad-hoc URL/devtools overrides as well as the server's evaluation.

  /** Force `getFlag(name)` to return `value`, ignoring URL overrides + eval. */
  overrideFlag(name: string, value: boolean): void {
    this.flagOverrides.set(name, value);
  }

  /** Force `getConfig(name)` to return `value`, ignoring URL overrides + eval. */
  overrideConfig(name: string, value: unknown): void {
    this.configOverrides.set(name, value);
  }

  /**
   * Force `getExperiment(name, …)` to return `{ inExperiment: true, group, params }`,
   * ignoring URL overrides, the eval result, and exposure logging.
   */
  overrideExperiment(name: string, group: string, params: Record<string, unknown>): void {
    this.experimentOverrides.set(name, { group, params });
  }

  /** Remove every programmatic override set via the override* methods. */
  clearOverrides(): void {
    this.flagOverrides.clear();
    this.configOverrides.clear();
    this.experimentOverrides.clear();
  }

  /**
   * The value a gate is FORCED to, if anything forces it: a programmatic or
   * devtools override first, then a `?se_gate_` / `?se_ks_` URL override.
   * `undefined` when neither applies. Emits no telemetry.
   * @internal — the precedence seam `flags.get` shares with {@link getFlagDetail}.
   */
  forcedFlag(name: string): boolean | undefined {
    const pov = this.flagOverrides.get(name);
    if (pov !== undefined) return pov;
    return readGateOverride(name) ?? undefined;
  }

  /**
   * Evaluate a gate and report WHY (LaunchDarkly variationDetail parity). A
   * local override OR a ?se_gate_/?se_ks_ URL override short-circuits BEFORE
   * telemetry; otherwise exactly one "gate" beacon is emitted. The server
   * pre-evaluates a gate's enabled/killed state into a plain boolean, so OFF
   * folds into DEFAULT here (the browser can't tell "disabled" from "rule
   * denied").
   */
  getFlagDetail(name: string): FlagDetail {
    // 1. A local or URL override wins and skips telemetry (mirrors the override path).
    const forced = this.forcedFlag(name);
    if (forced !== undefined) return { value: forced, reason: "OVERRIDE" };
    // Single telemetry emit for every non-override path.
    this.telemetry.emit("gate", name);
    // 2. No eval result yet.
    if (this.evalResult === null) return { value: false, reason: "CLIENT_NOT_READY" };
    // 3. Gate absent from the eval result. A partial payload (bootstrap or a
    //    malformed wire response) can lack the `flags` map entirely — treat
    //    that like the gate being absent, never crash the `in` lookup.
    const flags = this.evalResult.flags;
    if (!flags || !(name in flags)) return { value: false, reason: "FLAG_NOT_FOUND" };
    // 5. (OFF folds into DEFAULT — see doc comment.)
    const value = flags[name] ?? false;
    return { value, reason: value ? "RULE_MATCH" : "DEFAULT" };
  }

  /**
   * Read a feature gate. Returns `defaultValue` ONLY when the gate cannot be
   * evaluated (not ready or flag not found) — never for a gate that legitimately
   * evaluates to false. Plain `getFlag(name)` keeps returning false for a
   * missing flag.
   */
  getFlag(name: string, defaultValue = false): boolean {
    const d = this.getFlagDetail(name);
    if (d.reason === "CLIENT_NOT_READY" || d.reason === "FLAG_NOT_FOUND") return defaultValue;
    return d.value;
  }

  getConfig<T = unknown>(name: string, decode?: (raw: unknown) => T): T | undefined;
  getConfig<T = unknown>(name: string, opts: GetConfigOptions<T>): T;
  getConfig<T = unknown>(
    name: string,
    decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>,
  ): T | undefined {
    this.telemetry.emit("config", name);
    const opts: GetConfigOptions<T> =
      typeof decodeOrOpts === "function" ? { decode: decodeOrOpts } : (decodeOrOpts ?? {});
    const fallback = ("defaultValue" in opts ? opts.defaultValue : undefined) as T | undefined;
    const hasProgrammatic = this.configOverrides.has(name);
    if (!hasProgrammatic && this.evalResult === null) return fallback;
    const urlOv = hasProgrammatic ? undefined : readConfigOverride(name);
    const raw = hasProgrammatic
      ? this.configOverrides.get(name)
      : urlOv !== undefined
        ? urlOv
        : this.evalResult?.configs?.[name];
    if (raw === undefined) return fallback;
    if (!opts.decode) return raw as T;
    try {
      return opts.decode(raw);
    } catch (err) {
      logger.warn(`[shipeasy] getConfig('${name}') decode failed:`, String(err));
      return undefined;
    }
  }

  /**
   * Assign the visitor within a universe: `universe("checkout").assign()`. A
   * universe is a mutual-exclusion pool, so the visitor lands in ≤1 experiment;
   * the returned {@link Assignment} exposes `.group` / `.get(field, fallback)`
   * and auto-logs one exposure when enrolled (unless `disableAutoExposure` or
   * `assign({ logExposure: false })`). An un-enrolled visitor still resolves
   * `get()` to the universe defaults. This is the sole experiment read path —
   * there is no `getExperiment` (ask a universe, not an experiment).
   *
   * Pass the universe's param shape to type `.get()`:
   * `universe<{ button_color: string }>("checkout").assign().get("button_color")`.
   */
  universe<P = Record<string, unknown>>(
    name: string,
  ): { assign(opts?: { logExposure?: boolean }): Assignment<P> } {
    return { assign: (opts) => this.assignUniverse(name, opts) as Assignment<P> };
  }

  private assignUniverse(name: string, opts?: { logExposure?: boolean }): Assignment {
    this.telemetry.emit("experiment", name);
    const defaults = this.evalResult?.universes?.[name]?.defaults ?? {};

    // Programmatic override wins: an override on any experiment mapped to this
    // universe forces its variant (no exposure — an explicit in-code decision).
    for (const [expName, pov] of this.experimentOverrides) {
      if (this.evalResult?.experiments[expName]?.universe !== name) continue;
      return new AssignmentImpl(expName, pov.group, { ...defaults, ...pov.params });
    }
    // URL-forced variant (?se_exp_<name>=variant) — keyed by experiment name.
    for (const [expName, entry] of Object.entries(this.evalResult?.experiments ?? {})) {
      if (entry.universe !== name) continue;
      const ov = readExpOverride(expName);
      if (ov !== null) return new AssignmentImpl(expName, ov, { ...defaults, ...entry.params });
    }

    // Real enrolment: the ≤1 experiment in this universe the visitor is in.
    for (const [expName, entry] of Object.entries(this.evalResult?.experiments ?? {})) {
      if (entry.universe !== name || !entry.inExperiment) continue;
      const shouldLog = opts?.logExposure ?? !this.disableAutoExposure;
      if (shouldLog) this.buffer.pushExposure(expName, entry.group, this.userId, this.anonId);
      // Params are already merged (universe defaults ⊕ variant) by the edge.
      return new AssignmentImpl(expName, entry.group, entry.params);
    }
    return new AssignmentImpl(null, null, defaults);
  }

  /**
   * Subscribe to state changes — fires after identify() completes and on
   * `se:override:change` events from the devtools overlay. Returns an
   * unsubscribe function. Used by framework adapters to trigger re-renders.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (!this.overrideListenerInstalled && hasDomEvents()) {
      this.overrideListenerInstalled = true;
      window.addEventListener("se:override:change", this.onOverrideChange);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Publishes the SDK to `window.__shipeasy` so the devtools overlay can read
   * current values. Idempotent. Returns the bridge object for tests.
   */
  installBridge(): ShipeasySdkBridge | null {
    if (typeof window === "undefined") return null;
    const bridge: ShipeasySdkBridge = {
      getFlag: (n) => this.getFlag(n),
      // Devtools reads assignments by experiment name straight off the eval
      // result (the public read path is universe-first; this is display-only).
      getExperiment: (n) => {
        const entry = this.evalResult?.experiments[n];
        return { inExperiment: entry?.inExperiment ?? false, group: entry?.group ?? "control" };
      },
      getConfig: (n) => this.getConfig(n),
      getKillswitch: (n) => this.getKillswitch(n),
      user: this.lastUser,
    };
    (window as unknown as { __shipeasy?: ShipeasySdkBridge }).__shipeasy = bridge;
    dispatchWindow("se:state:update");
    return bridge;
  }

  track(eventName: string, props?: Record<string, unknown>): void {
    if (this.offline) return; // no-op when the network is disabled
    this.buffer.pushMetric(eventName, this.userId, this.anonId, this.stripPrivate(props));
  }

  /** Drop caller-marked private attributes from an outbound props bag. */
  private stripPrivate(
    props: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!props || this.privateAttributes.length === 0) return props;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      if (!this.privateAttributes.includes(k)) out[k] = v;
    }
    return out;
  }

  /**
   * Read a killswitch from the server's evaluated state. Without `switchKey`,
   * returns true when the killswitch is whole-killed. With `switchKey`, returns
   * the per-switch state. Returns false for unknown killswitches / switches.
   */
  getKillswitch(name: string, switchKey?: string): boolean {
    this.telemetry.emit("ks", name);
    if (this.evalResult === null) return false;
    const ks = this.evalResult.killswitches?.[name];
    if (ks === undefined) return false;
    if (typeof ks === "boolean") return switchKey === undefined ? ks : false;
    if (switchKey === undefined) return false;
    return ks[switchKey] === true;
  }

  async flush(): Promise<void> {
    await this.buffer.flushAsync();
  }

  destroy(): void {
    this.buffer.flush();
    this.buffer.destroy();
    this.listeners.clear();
    this.devtoolsEventListeners.clear();
    if (this.overrideListenerInstalled && typeof window !== "undefined") {
      window.removeEventListener("se:override:change", this.onOverrideChange);
      this.overrideListenerInstalled = false;
    }
  }
}

/** Render an override value for the devtools event feed. Never throws. */
function devtoolsEventValue(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

// ---- URL overrides ----
//
// Single source of truth for ?se_ks_, ?se_config_, ?se_exp_ params. Mirrored
// (but not duplicated) by the browser devtools' overrides.ts which writes them.

const TRUE_RX = /^(true|on|1|yes)$/i;
const FALSE_RX = /^(false|off|0|no)$/i;

function parseBool(raw: string): boolean | null {
  if (TRUE_RX.test(raw)) return true;
  if (FALSE_RX.test(raw)) return false;
  return null;
}

function decodeConfigValue(raw: string): unknown {
  if (raw.startsWith("b64:")) {
    try {
      const json = atob(raw.slice(4).replace(/-/g, "+").replace(/_/g, "/"));
      return JSON.parse(json);
    } catch {
      return raw;
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const DEV_OV_COOKIE = "se_ov_dev";

/**
 * Dev-only: mirror the current URL's override params (`se_gate_` / `se_ks_` /
 * `se_config_` / `se_exp_`) into the unsigned `se_ov_dev` session cookie so a
 * server opted in with `devOverrides` sees them too. Params present -> write;
 * none -> delete. The whole body sits behind the literal NODE_ENV guard so
 * bundlers fold it away and production builds ship none of it.
 */
function syncDevOverrideCookie(explicitEnv?: string): void {
  if (typeof process !== "undefined" && process.env.NODE_ENV !== "production") {
    try {
      if (explicitEnv === "prod") return;
      if (typeof document === "undefined" || typeof window === "undefined" || !window.location) {
        return;
      }
      const gates: Record<string, boolean> = {};
      const configs: Record<string, unknown> = {};
      const exps: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(window.location.search)) {
        const g = ["se_ks_", "se_gate_", "se-gate-"].find((p) => k.startsWith(p));
        if (g) {
          const b = parseBool(v);
          if (b !== null) gates[k.slice(g.length)] = b;
          continue;
        }
        const c = ["se_config_", "se-config-"].find((p) => k.startsWith(p));
        if (c) {
          configs[k.slice(c.length)] = decodeConfigValue(v);
          continue;
        }
        const e = ["se_exp_", "se-exp-"].find((p) => k.startsWith(p));
        if (e && v !== "" && v !== "default" && v !== "none") exps[k.slice(e.length)] = v;
      }
      const has =
        Object.keys(gates).length + Object.keys(configs).length + Object.keys(exps).length > 0;
      if (has) {
        const bytes = new TextEncoder().encode(JSON.stringify({ gates, configs, exps }));
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        const val = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const secure = window.location.protocol === "https:" ? "; secure" : "";
        writeOverrideCookie(DEV_OV_COOKIE, val, `samesite=lax${secure}`);
      } else {
        clearOverrideCookie(DEV_OV_COOKIE);
      }
    } catch {
      /* never let a dev convenience break the app */
    }
  }
}

function readParam(canonical: string, legacy?: string): string | null {
  if (typeof window === "undefined" || !window.location) return null;
  const params = new URLSearchParams(window.location.search);
  const direct = params.get(canonical);
  if (direct !== null) return direct;
  if (legacy) {
    const legacyVal = params.get(legacy);
    if (legacyVal !== null) return legacyVal;
  }
  return null;
}

/**
 * Headers that carry the override cookies to an API the browser will not send
 * them to (e.g. a token-auth API on another origin): `{ "X-Shipeasy-Overrides":
 * "se_ov=…; se_ov_dev=…" }` built from the current `document.cookie`, or `{}`
 * when neither cookie is present. Spread it into your request headers:
 *
 * ```ts
 * fetch(url, { headers: { ...getOverrideHeaders() } });
 * // Apollo: new HttpLink({ uri, headers: { ...getOverrideHeaders() } })
 * ```
 *
 * The API's CORS config must allow the `X-Shipeasy-Overrides` request header.
 */
export function getOverrideHeaders(): Record<string, string> {
  if (typeof document === "undefined") return {};
  try {
    const out: string[] = [];
    for (const name of ["se_ov", "se_ov_dev"]) {
      for (const part of document.cookie.split(";")) {
        const eq = part.indexOf("=");
        if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
        const v = part.slice(eq + 1).trim();
        if (v) {
          out.push(`${name}=${v}`);
          break;
        }
      }
    }
    return out.length ? { "X-Shipeasy-Overrides": out.join("; ") } : {};
  } catch {
    return {};
  }
}

export function readGateOverride(name: string): boolean | null {
  const v =
    readParam(`se_ks_${name}`) ?? readParam(`se_gate_${name}`) ?? readParam(`se-gate-${name}`);
  return v === null ? null : parseBool(v);
}

export function readConfigOverride(name: string): unknown {
  const v = readParam(`se_config_${name}`, `se-config-${name}`);
  if (v === null) return undefined;
  return decodeConfigValue(v);
}

export function readExpOverride(name: string): string | null {
  const v = readParam(`se_exp_${name}`, `se-exp-${name}`);
  if (v === null || v === "" || v === "default" || v === "none") return null;
  return v;
}

export function isDevtoolsRequested(): boolean {
  if (typeof window === "undefined" || !window.location) return false;
  const p = new URLSearchParams(window.location.search);
  return p.has("se") || p.has("se_devtools") || p.has("se-devtools");
}

// ---- Devtools bridge + loader ----

/** Bridge written to window.__shipeasy — mirrors the browser devtools' contract. */
export interface ShipeasySdkBridge {
  getFlag(name: string): boolean;
  getExperiment(name: string): { inExperiment: boolean; group: string } | undefined;
  getConfig(name: string): unknown;
  /** Live killswitch state (true = killed) — the devtools Killswitches panel reads it. */
  getKillswitch?(name: string): boolean;
  /** Last identify() payload (caller fields ⊕ auto-collected attrs) — the
   *  devtools User panel reads it. Null before the app identifies. */
  user?: Record<string, unknown> | null;
}

interface DevtoolsMod {
  init(opts: { adminUrl?: string; edgeUrl?: string }): void;
  destroy(): void;
}

/** The hosted overlay bundle's globals (set by `se-devtools.js` itself). */
interface DevtoolsBundleGlobals {
  /** Legacy: an IIFE build exposing init/destroy. The hosted bundle does not set it. */
  __shipeasy_devtools_global?: DevtoolsMod;
  /** Set by the hosted `se-devtools.js` once it has started. */
  __se_devtools_ready?: boolean;
  /** Read by the hosted bundle at startup (e.g. `{ adminUrl }`). */
  __se_devtools_config?: Record<string, unknown>;
}

let _devtoolsBundleInjected = false;

/**
 * True when the hosted `se-devtools.js` overlay is already on the page — it
 * finished starting (`__se_devtools_ready`), or its `<script>` tag is there
 * (mounted by an SSR layout, or still loading). The bundle owns its own
 * `Shift+Alt+S` / `?se` listeners, so the SDK must not drive it a second time.
 */
function isDevtoolsBundleMounted(): boolean {
  if (typeof window === "undefined") return false;
  if ((window as unknown as DevtoolsBundleGlobals).__se_devtools_ready) return true;
  if (_devtoolsBundleInjected) return true;
  try {
    return !!document?.querySelector?.('script[src*="se-devtools.js"]');
  } catch {
    return false;
  }
}

/**
 * Load the hosted overlay (`{baseUrl}/se-devtools.js`) on demand — the same
 * pattern as the i18n loader. `data-open` tells the bundle the open was
 * already requested (hotkey or `?se`), so it mounts as soon as it starts
 * instead of waiting for a second key press — and a router that strips `?se`
 * from the URL before the script lands cannot swallow the request.
 * Idempotent; returns false when there is no DOM or no client key to hand it.
 */
function injectDevtoolsBundle(opts: {
  clientKey?: string;
  baseUrl?: string;
  adminUrl?: string;
}): boolean {
  if (_devtoolsBundleInjected) return true;
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return false;
  }
  if (!opts.clientKey || !document.head) return false;
  _devtoolsBundleInjected = true;
  try {
    if (opts.adminUrl) {
      const w = window as unknown as DevtoolsBundleGlobals;
      w.__se_devtools_config = { adminUrl: opts.adminUrl, ...(w.__se_devtools_config ?? {}) };
    }
    const base = (opts.baseUrl ?? "https://cdn.shipeasy.ai").replace(/\/$/, "");
    const s = document.createElement("script");
    s.src = `${base}/se-devtools.js`;
    s.setAttribute("data-client-api-key", opts.clientKey);
    s.setAttribute("data-open", "1");
    s.async = true;
    document.head.appendChild(s);
    return true;
  } catch {
    _devtoolsBundleInjected = false;
    return false;
  }
}

interface LoadDevtoolsOptions {
  adminUrl?: string;
  edgeUrl?: string;
  /** Public client key — lets the SDK load `se-devtools.js` when the page has not mounted it. */
  clientKey?: string;
  /** Where `se-devtools.js` is served from. Defaults to `https://cdn.shipeasy.ai`. */
  baseUrl?: string;
}

/**
 * Open the devtools overlay. When the hosted `se-devtools.js` bundle is not on
 * the page (a Vite / SPA / static page whose HTML no SSR layout rendered), it
 * is loaded from `baseUrl` and opens once it starts. When it is already
 * mounted, the bundle handles the open itself. Warns — never silently no-ops —
 * when there is no client key to load it with.
 */
export function loadDevtools(opts: LoadDevtoolsOptions = {}): void {
  if (typeof window === "undefined") return;
  const wGlobal = window as unknown as DevtoolsBundleGlobals;
  const mod = wGlobal.__shipeasy_devtools_global;
  if (!mod) {
    if (isDevtoolsBundleMounted()) return;
    if (!injectDevtoolsBundle(opts)) {
      logger.warn(
        "[shipeasy] devtools overlay requested but se-devtools.js is not on the page and " +
          "there is no client key to load it with. Call shipeasy({ clientKey }) or add " +
          '<script src="https://cdn.shipeasy.ai/se-devtools.js" data-client-api-key="…">.',
      );
    }
    return;
  }
  mod.init(opts);

  const w = window as unknown as { __shipeasy_devtools?: { toggle: () => void } };
  if (!w.__shipeasy_devtools) {
    let visible = true;
    w.__shipeasy_devtools = {
      toggle() {
        if (visible) {
          mod.destroy();
          visible = false;
        } else {
          mod.init(opts);
          visible = true;
        }
      },
    };
  }
}

interface AttachDevtoolsOptions {
  /** Hotkey string in the form "Shift+Alt+S". */
  hotkey?: string;
  adminUrl?: string;
  edgeUrl?: string;
  /** Public client key — used to load `se-devtools.js` on demand. */
  clientKey?: string;
  /** Where `se-devtools.js` is served from. Defaults to `https://cdn.shipeasy.ai`. */
  baseUrl?: string;
}

/**
 * One-call bootstrap for the devtools overlay. Installs the bridge, opens the
 * overlay if the page was opened with `?se`, registers a hotkey listener for
 * opening it, and re-publishes the bridge after each `identify()`/override
 * change. The overlay itself is the hosted `se-devtools.js`: loaded on demand
 * when the page has not mounted it. Returns an unsubscribe function for
 * cleanup (e.g. React effect teardown).
 */
export function attachDevtools(
  client: Engine,
  opts: AttachDevtoolsOptions = {},
): () => void {
  // Devtools overlay is inherently DOM-only (hotkey listener + bridge on window).
  // No DOM (React Native / SSR) → nothing to attach.
  if (!hasDomEvents()) return () => {};

  const hotkey = opts.hotkey ?? "Shift+Alt+S";
  const parts = hotkey.split("+");
  const key = parts[parts.length - 1];
  const shift = parts.includes("Shift");
  const alt = parts.includes("Alt") || parts.includes("Option");
  const ctrl = parts.includes("Ctrl") || parts.includes("Control");
  const meta = parts.includes("Meta") || parts.includes("Cmd");
  // Match letters on e.code: on macOS Option+Shift+S mutates e.key to "Í", so
  // an e.key match never fires there. Same rule as the overlay's own listener.
  const code = /^[a-zA-Z]$/.test(key) ? `Key${key.toUpperCase()}` : null;
  const loadOpts: LoadDevtoolsOptions = {
    adminUrl: opts.adminUrl,
    edgeUrl: opts.edgeUrl,
    clientKey: opts.clientKey,
    baseUrl: opts.baseUrl,
  };

  client.installBridge();
  if (isDevtoolsRequested()) loadDevtools(loadOpts);

  let loaded = isDevtoolsRequested();
  function onKeyDown(e: KeyboardEvent) {
    const keyMatches = code
      ? e.code === code || e.key === key
      : String(e.key).toLowerCase() === key.toLowerCase();
    if (
      keyMatches &&
      e.shiftKey === shift &&
      e.altKey === alt &&
      e.ctrlKey === ctrl &&
      e.metaKey === meta
    ) {
      const w = window as unknown as DevtoolsBundleGlobals & {
        __shipeasy_devtools?: { toggle: () => void };
      };
      // The hosted bundle carries its own hotkey listener — once it is on the
      // page it toggles itself; acting here too would double-toggle.
      if (!w.__shipeasy_devtools_global) {
        if (!isDevtoolsBundleMounted()) loadDevtools(loadOpts);
        return;
      }
      if (!loaded) {
        loaded = true;
        loadDevtools(loadOpts);
      } else {
        w.__shipeasy_devtools?.toggle();
      }
    }
  }
  window.addEventListener("keydown", onKeyDown);
  const unsubBridge = client.subscribe(() => client.installBridge());

  return () => {
    window.removeEventListener("keydown", onKeyDown);
    unsubBridge();
  };
}

// ---- Module-scope singletons ----
//
// Most apps want one client per page. Rather than ask every callsite to
// pass a `Engine` instance around, expose a configurable
// singleton plus two facade objects (`flags`, `i18n`) that any module —
// React component, event handler, util fn, plain JS — can import directly:
//
//   import { configureShipeasy, flags, i18n } from "@shipeasy/sdk/client";
//   configureShipeasy({ sdkKey: "...", baseUrl: "..." });
//   await flags.identify({ user_id });
//   flags.get("new_checkout");
//   i18n.t("hero.title", "Welcome, {{name}}", { name });
//
// The React adapter wraps the same singletons and adds a re-render
// subscription — it does not re-export them, so customers consistently
// reach for the central import.

let _client: Engine | null = null;

/** Configure the singleton. Idempotent — re-calling with the same opts is a no-op. */
// ---- Unified top-level configure API ----

export interface ShipeasyClientConfig {
  /**
   * Public client key — the ONLY key the browser entrypoint accepts. Authenticates
   * /sdk/evaluate, /collect and the runtime i18n loader (/sdk/i18n/strings). Safe to
   * expose (e.g. NEXT_PUBLIC_ env vars). This is a different key from the server key
   * passed to `shipeasy({ serverKey })` in @shipeasy/sdk/server — never use the
   * server key here.
   */
  clientKey: string;
  /** Override the ShipEasy CDN/edge base URL. Defaults to https://cdn.shipeasy.ai. */
  baseUrl?: string;
  /**
   * Which published env to read values from — also the fallback signal for the
   * environment-derived egress defaults (see {@link isNetworkEnabled}) when the
   * browser exposes no native `NODE_ENV`. Defaults to `"prod"`.
   */
  env?: EngineEnv;
  /** Override the admin URL for the devtools overlay (dev use). */
  adminUrl?: string;
  /**
   * i18n profile for the runtime string loader, e.g. "en:prod". Defaults to the
   * profile the server recorded in window.__SE_BOOTSTRAP, then "en:prod".
   */
  i18nProfile?: string;
  /** i18n behaviour toggles. */
  i18n?: {
    /**
     * Render each i18n key verbatim instead of resolving its translated value —
     * `i18n.t("checkout.cta", "Place order")` returns `"checkout.cta"`. Meant
     * for tests/snapshots that assert against stable data instead of copy that
     * changes when a translation is edited. Process-wide.
     *
     * Defaults to `true` when the runtime env is `"test"` (`SHIPEASY_ENV` /
     * `NODE_ENV`, i.e. under jest/vitest), `false` otherwise. Pass an explicit
     * boolean to override the env default in either direction.
     */
    renderKeysOnly?: boolean;
  };
  /**
   * Skip the lazy auto-identify({}) at boot. Defaults to true (auto-identify on).
   * Turn off when the host has its own identify orchestration and wants to
   * avoid the initial anon /sdk/evaluate round-trip.
   */
  autoIdentify?: boolean;
  /**
   * Capture web vitals (LCP, CLS, INP, TTFB, FCP, navigation timing) and
   * engagement signals (abandonment) as `__auto_*` metric events, plus JS /
   * network errors as structured error events in the errors primitive (same
   * pipeline as `see()` — grouped by fingerprint, near-real-time). Defaults
   * to `true`.
   *
   * Pass `false` to disable everything, or a per-group object to narrow:
   *
   * ```ts
   * shipeasy({ clientKey, autoCollect: false });               // off
   * shipeasy({ clientKey, autoCollect: { errors: false } });   // vitals + engagement only
   * shipeasy({ clientKey });                                   // all groups on
   * ```
   *
   * Since 4.1.0, `__auto_*` metric events are only emitted for visitors who
   * are in ≥1 active experiment (the analysis pipeline reads nothing else;
   * gating cuts the dominant Analytics Engine write cost at scale). Pass
   * `{ always: true }` to collect site-wide vitals regardless of experiment
   * participation:
   *
   * ```ts
   * shipeasy({ clientKey, autoCollect: { always: true } });    // site-wide vitals
   * ```
   *
   * `__auto_abandoned` is always emitted (it fires when the user leaves
   * before exposures could land) and error capture is unaffected.
   */
  autoCollect?: boolean | (Partial<AutoCollectGroups> & { always?: boolean });
  /**
   * How chatty the SDK is on `console` when it swallows an internal error.
   * `silent` < `error` < `warn` < `info` < `debug`; defaults to `"warn"`. Every
   * runtime read/track/see call fails silently to a safe default and reports the
   * cause at this level. See {@link EngineOptions.logLevel}.
   */
  logLevel?: LogLevel;
  /**
   * Master network switch — `false` puts the browser SDK fully offline (no
   * /sdk/evaluate, no /collect, no telemetry, no error self-monitoring).
   * Defaults to environment-derived: ON in production, OFF everywhere else
   * (in the browser, "production" comes from `env`, default `"prod"`). See
   * {@link EngineOptions.isNetworkEnabled}.
   */
  isNetworkEnabled?: boolean;
  /**
   * Disable per-evaluation usage telemetry ("tracking"). Defaults to
   * environment-derived: ON in production, OFF everywhere else. Every
   * flag/config/experiment/killswitch read fires one fire-and-forget beacon
   * counted by Cloudflare's native per-path analytics. Pass `true` to force off.
   */
  disableTelemetry?: boolean;
  /**
   * Opt out of SDK-internal error self-monitoring. Internal SDK failures ("on
   * our end") are reported to Shipeasy's own project (never yours) so we can
   * track SDK bugs. ON by default. See
   * {@link EngineOptions.disableInternalErrorReporting}.
   */
  disableInternalErrorReporting?: boolean;
  /**
   * Suppress automatic exposure logging in `flags.getExperiment` (Statsig's
   * `disableExposureLogging`). Default false. When true, call
   * `flags.logExposure(name)` at the treatment's render to log the exposure.
   */
  disableAutoExposure?: boolean;
  /**
   * Attribute names usable for targeting but never persisted in analytics
   * (LD/Statsig `privateAttributes`). Sent to the edge for evaluation, never
   * stored, and stripped from `flags.track(props)`. See
   * {@link EngineOptions.privateAttributes}.
   */
  privateAttributes?: string[];
  /**
   * Sticky bucketing (doc 20 §2). ON by default — locks each enrolled unit to
   * its first-assigned variant via the `__se_sticky` cookie. Pass `false` to
   * opt out. See {@link EngineOptions.stickyBucketing}.
   */
  stickyBucketing?: boolean;
  /**
   * Pluggable anon-id persistence for non-DOM runtimes (React Native / Expo).
   * Back it with AsyncStorage so the anonymous id — and thus bucketing — stays
   * stable across app launches. See {@link AnonymousStore}.
   */
  anonymousStore?: AnonymousStore;
}

/**
 * Initialise the ShipEasy client SDK and wire up lazy devtools.
 * Call this once at app startup (e.g. in a useEffect in your root layout).
 * Returns a cleanup function — call it on unmount to remove event listeners.
 *
 * Lazy-identifies the visitor under the hood with a stable anonId + auto-collected
 * browser attrs (locale, timezone, path, screen, referrer, user_agent), so flags
 * and experiments are warm without callers having to wire identify() manually.
 * A later flags.identify({ user_id }) overrides this in place; anonId stays stable.
 */
export function shipeasy(opts: ShipeasyClientConfig): () => void {
  const ac = opts.autoCollect;
  const blanket = ac === false ? false : true;
  const acObj = ac && typeof ac === "object" ? ac : undefined;
  const groups: Partial<AutoCollectGroups> | undefined = acObj
    ? { vitals: acObj.vitals, errors: acObj.errors, engagement: acObj.engagement }
    : undefined;
  const baseUrl = opts.baseUrl ?? "https://cdn.shipeasy.ai";
  const client = configureShipeasy({
    sdkKey: opts.clientKey,
    baseUrl,
    env: opts.env,
    logLevel: opts.logLevel,
    autoGuardrails: blanket,
    autoGuardrailGroups: groups,
    autoCollectAlways: acObj?.always === true,
    isNetworkEnabled: opts.isNetworkEnabled,
    disableTelemetry: opts.disableTelemetry,
    disableInternalErrorReporting: opts.disableInternalErrorReporting,
    disableAutoExposure: opts.disableAutoExposure,
    privateAttributes: opts.privateAttributes,
    stickyBucketing: opts.stickyBucketing,
    anonymousStore: opts.anonymousStore,
  });
  // Honour an explicit renderKeysOnly override (else it defaults to env==test).
  setI18nRenderKeysOnly(opts.i18n?.renderKeysOnly);
  // Inject the runtime i18n loader with the client key. The server no longer
  // does this (it doesn't hold the client key); the SSR shim in __SE_BOOTSTRAP
  // covers first paint, then this loader fetches fresh strings client-side.
  injectI18nLoader(opts.clientKey, baseUrl, opts.i18nProfile);
  flags.notifyMounted();
  if (opts.autoIdentify !== false) {
    void client.identify({}).catch((err) => {
      logger.warn("[shipeasy] auto-identify failed:", String(err));
    });
  }
  return attachDevtools(client, { adminUrl: opts.adminUrl, clientKey: opts.clientKey, baseUrl });
}

export function configureShipeasy(opts: EngineOptions): Engine {
  if (_client) return _client;
  _client = new Engine(opts);
  return _client;
}

/** Returns the configured singleton, or null if configureShipeasy() hasn't run yet. */
export function getShipeasyClient(): Engine | null {
  return _client;
}

/**
 * Test helper — drop the singleton so the next configureShipeasy() builds fresh.
 * Not part of the documented surface; production code should never call this.
 */
export function _resetShipeasyForTests(): void {
  _client?.destroy();
  _client = null;
  _i18nLoaderInjected = false;
  _i18nProfile = null;
  _devtoolsBundleInjected = false;
}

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

// Bootstrap payload injected by the server via `window.__SE_BOOTSTRAP`.
// Allows flags.get/getConfig to return real values synchronously on first
// render when the server has pre-evaluated them, without hitting _mountedAndReady.
export interface BootstrapPayload {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<
    string,
    { inExperiment: boolean; group: string; params: Record<string, unknown> }
  >;
  /**
   * Killswitch state, flattened by the server. A value of `boolean` means the
   * killswitch is killed as a whole (no per-switch detail); a `Record` means
   * the killswitch is not whole-killed and the map carries per-switch state.
   */
  killswitches?: Record<string, boolean | Record<string, boolean>>;
  /** i18n profile the server rendered with, so the client loader matches. No key is embedded. */
  i18nProfile?: string;
  apiUrl?: string;
  /** Stable anonymous bucketing id the server evaluated against (cross-SDK contract). */
  anonId?: string;
  /**
   * The identified user the SERVER evaluated against (its `identify()` result),
   * emitted as `data-user`. The browser SDK adopts it so `bridge.user` shows the
   * server's identity and the bootstrap flags are already this user's — no
   * anon→identified flip. A later client `identify()` reconciles against it
   * (no-op when it matches). Absent for anonymous SSR.
   */
  user?: User;
}

// Parsed once from the bootstrap tag and reused. The tag is static SSR markup,
// so a found payload never goes stale within a page.
let _bootstrapFromTag: BootstrapPayload | null = null;

/**
 * Read the SSR payload straight off the se-bootstrap.js tag's data-* attributes.
 * The external loader normally hydrates window.__SE_BOOTSTRAP, but it may not
 * have executed yet (or 404 in local dev) — the attributes are in the DOM from
 * first paint, so this keeps synchronous first-render flag reads correct.
 */
function readBootstrapTag(): BootstrapPayload | null {
  if (_bootstrapFromTag) return _bootstrapFromTag;
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  const el = document.querySelector("script[data-se-bootstrap]");
  if (!el) return null;
  const J = (name: string): Record<string, unknown> => {
    try {
      return JSON.parse(el.getAttribute(name) || "{}") as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const userAttr = el.getAttribute("data-user");
  const bs = {
    flags: J("data-flags") as Record<string, boolean>,
    configs: J("data-configs"),
    experiments: J("data-experiments") as BootstrapPayload["experiments"],
    killswitches: J("data-killswitches") as BootstrapPayload["killswitches"],
    i18nProfile: el.getAttribute("data-i18n-profile") || undefined,
    apiUrl: el.getAttribute("data-api-url") || undefined,
    anonId: el.getAttribute("data-anon-id") || undefined,
    user: userAttr ? (J("data-user") as User) : undefined,
  } as BootstrapPayload & { anonId?: string };
  _bootstrapFromTag = bs;
  return bs;
}

function getBootstrap(): BootstrapPayload | null {
  if (typeof window === "undefined") return null;
  const g = (window as unknown as { __SE_BOOTSTRAP?: BootstrapPayload }).__SE_BOOTSTRAP;
  if (g) {
    // `data-user` is a newer bootstrap attribute; an older se-bootstrap.js loader
    // hydrates __SE_BOOTSTRAP without it. The tag attributes are always in the
    // DOM, so supplement the identity from there — no loader redeploy needed.
    if (g.user === undefined) {
      const fromTag = readBootstrapTag()?.user;
      if (fromTag) g.user = fromTag;
    }
    return g;
  }
  return readBootstrapTag();
}

// One-way latch set by FlagsBoundary after React hydration completes.
// flags.get/getConfig return safe SSR defaults until this is true, which
// prevents hydration mismatches on force-static pages when ?se_ks_* params
// are present in the URL.
let _mountedAndReady = false;

// Listener set for the no-client case: lets FlagsBoundary subscribe to
// se:override:change events (dispatched by devtools on URL param changes).
const _standaloneListeners = new Set<() => void>();
let _standaloneOverrideWired = false;

function wireStandaloneOverride(): void {
  if (_standaloneOverrideWired || !hasDomEvents()) return;
  _standaloneOverrideWired = true;
  window.addEventListener("se:override:change", () => {
    for (const cb of _standaloneListeners) cb();
  });
}

/**
 * Project devtools capabilities from the configured client's last eval, or
 * `null` before configure()/the first eval. The devtools overlays read this to
 * decide which affordances to render (e.g. the public bug button). Subscribe
 * to changes with {@link subscribeDevtoolsCapabilities}.
 */
export function getDevtoolsCapabilities(): DevtoolsCapabilities | null {
  return _client?.devtoolsCapabilities ?? null;
}

/**
 * Notify `listener` whenever the configured client's state changes (eval landed,
 * identify resolved). Safe to call before configure() — the listener is wired to
 * the singleton lazily on the next state change; returns an unsubscribe.
 */
export function subscribeDevtoolsCapabilities(listener: () => void): () => void {
  if (_client) return _client.subscribe(listener);
  // Not configured yet: poll for the singleton, then attach. Cheap (1 Hz) and
  // self-terminating — devtools overlays are the only expected caller.
  let unsub: (() => void) | null = null;
  const timer = setInterval(() => {
    if (_client) {
      clearInterval(timer);
      unsub = _client.subscribe(listener);
      listener();
    }
  }, 1000);
  return () => {
    clearInterval(timer);
    unsub?.();
  };
}

/**
 * Universal flags facade. Methods return safe defaults when the singleton
 * hasn't been configured yet (false / undefined / `notIn` experiment), so
 * importing this in a module that loads before app boot is harmless.
 */
export const flags = {
  configure(opts: EngineOptions): void {
    configureShipeasy(opts);
  },
  identify(user: User): Promise<void> {
    if (!_client) {
      logger.warn("[shipeasy] flags.identify called before configureShipeasy()");
      return Promise.resolve();
    }
    return _client.identify(user);
  },
  /**
   * Read a feature gate.
   * Priority: bootstrap → CDN/URL-override (post-mount) → false.
   * Bootstrap is safe before mount because the server rendered with the same values.
   * Everything else gates on _mountedAndReady to prevent hydration mismatches on
   * force-static pages where SSR has no flag data.
   */
  get(name: string, defaultValue = false): boolean {
    return safeRun("flags.get", defaultValue, () => {
      const bs = getBootstrap();
      // After hydration an override (programmatic, devtools or `?se_gate_`)
      // beats the SSR bootstrap, the same precedence getFlag documents. Before
      // it, the bootstrap alone answers so the first client render matches the
      // server's and nothing mismatches. Checking the bootstrap first left
      // every override dead on any page the server bootstrapped.
      if (_mountedAndReady) {
        const forced = _client ? _client.forcedFlag(name) : (readGateOverride(name) ?? undefined);
        if (forced !== undefined) return forced;
      }
      if (bs !== null && name in bs.flags) return bs.flags[name];
      if (!_mountedAndReady) return defaultValue;
      if (_client) return _client.getFlag(name, defaultValue); // evalResult (overrides handled above)
      return defaultValue;
    });
  },
  /** Evaluate a gate and report why (value + reason). See {@link FlagDetail}. */
  getDetail(name: string): FlagDetail {
    return safeRun<FlagDetail>("flags.getDetail", { value: false, reason: "CLIENT_NOT_READY" }, () => {
      if (_client) return _client.getFlagDetail(name);
      const ov = readGateOverride(name);
      if (ov !== null) return { value: ov, reason: "OVERRIDE" };
      return { value: false, reason: "CLIENT_NOT_READY" };
    });
  },
  getConfig<T = unknown>(name: string, decode?: (raw: unknown) => T): T | undefined {
    return safeRun<T | undefined>("flags.getConfig", undefined, () => {
    const bs = getBootstrap();
    if (bs !== null && name in bs.configs) {
      const raw = bs.configs[name];
      if (!decode) return raw as T;
      try {
        return decode(raw);
      } catch {
        return undefined;
      }
    }
    if (!_mountedAndReady) return undefined;
    if (_client) return _client.getConfig(name, decode);
    const ov = readConfigOverride(name);
    if (ov === undefined) return undefined;
    if (!decode) return ov as T;
    try {
      return decode(ov);
    } catch {
      return undefined;
    }
    });
  },
  /**
   * Assign the visitor within a universe: `flags.universe("checkout").assign()`.
   * A universe is a mutual-exclusion pool, so the visitor lands in ≤1 experiment;
   * the returned {@link Assignment} exposes `.group` / `.get(field, fallback)`
   * and auto-logs one exposure when enrolled. Before configure() (or on error)
   * returns a safe not-enrolled handle. Replaces the removed `getExperiment` —
   * read experiments by universe, never by name.
   *
   * Pass the universe's param shape to type `.get()`:
   * `flags.universe<{ button_color: string }>("checkout")`.
   */
  universe<P = Record<string, unknown>>(
    name: string,
  ): { assign(opts?: { logExposure?: boolean }): Assignment<P> } {
    return {
      assign: (opts): Assignment<P> =>
        safeRun<Assignment<P>>(
          "flags.universe.assign",
          new AssignmentImpl(null, null, {}) as Assignment<P>,
          () =>
            (_client
              ? _client.universe(name).assign(opts)
              : new AssignmentImpl(null, null, {})) as Assignment<P>,
        ),
    };
  },
  track(eventName: string, props?: Record<string, unknown>): void {
    safeRun("flags.track", undefined, () => _client?.track(eventName, props));
  },
  /**
   * Read a killswitch. Without `switchKey`, returns true when the killswitch is
   * killed as a whole. With `switchKey`, returns true when that specific switch
   * is on. Unknown killswitches / switches return false.
   *
   * Priority: bootstrap → CDN evalResult (post-mount) → false. Matches the
   * pattern used by `flags.get` / `flags.getConfig` so SSR-hydrated values are
   * available synchronously on first render.
   */
  ks(name: string, switchKey?: string): boolean {
    return safeRun("flags.ks", false, () => {
      const bs = getBootstrap();
      if (bs !== null && bs.killswitches && name in bs.killswitches) {
        const ks = bs.killswitches[name];
        if (typeof ks === "boolean") return switchKey === undefined ? ks : false;
        if (switchKey === undefined) return false;
        return ks[switchKey] === true;
      }
      if (!_mountedAndReady) return false;
      return _client?.getKillswitch(name, switchKey) ?? false;
    });
  },
  flush(): Promise<void> {
    return _client?.flush() ?? Promise.resolve();
  },
  /**
   * Called by FlagsBoundary after React hydration to unlock flag reads.
   * Dispatches se:override:change so subscribers (FlagsBoundary) re-render
   * once with real values — URL overrides and CDN-loaded flags.
   *
   * Always dispatches even if already mounted: in React hydration-recovery
   * renders the latch is already true so the early-return guard would swallow
   * the event, leaving the re-mounted subtree stuck with stale (empty) values.
   */
  notifyMounted(): void {
    _mountedAndReady = true;
    dispatchWindow("se:override:change");
  },
  /** Subscribe for change notifications (identify/override). Used by framework adapters. */
  subscribe(listener: () => void): () => void {
    if (_client) return _client.subscribe(listener);
    // No client configured — still wire se:override:change so devtools can trigger re-renders.
    _standaloneListeners.add(listener);
    wireStandaloneOverride();
    return () => _standaloneListeners.delete(listener);
  },
  /** True once identify() has completed and flags are available. */
  get ready(): boolean {
    return _client?.ready ?? false;
  },
};

// ---- Top-level user-bound API (configure once, then `new Client(user)`) ----
//
// The ergonomic front door, mirroring the server entry. Configure the SDK ONCE
// with the public client key and an optional transform from YOUR user object to
// targeting attributes, then evaluate per user with `new Client(user)`.
//
// The browser is single-user: there is one configured Engine and one identified
// visitor at a time. `new Client(user)` therefore runs the configured
// `attributes` transform and calls `engine.identify()` under the hood
// (fire-and-forget — identify is async). getFlag/getConfig/etc. then read the
// engine's latest eval result. Await `client.ready()` (or `flags.ready`) when
// you need the first /sdk/evaluate round-trip to have resolved.

/** Transform YOUR application's user object into Shipeasy targeting attributes. */
export type AttributesFn<U = unknown> = (user: U) => User;

const _identityAttributes: AttributesFn = (user) =>
  user && typeof user === "object" ? (user as User) : {};

let _attributes: AttributesFn = _identityAttributes;

export interface ConfigureOptions<U = unknown> extends Omit<ShipeasyClientConfig, "clientKey"> {
  /** Public client key — the single key the browser side accepts (NEXT_PUBLIC_SHIPEASY_CLIENT_KEY). */
  clientKey: string;
  /**
   * Map your own user object into the attribute bag every flag/experiment
   * evaluation sees. Runs once per `new Client(user)`. Omit when you already
   * pass a plain attribute object (identity transform — the object is used
   * verbatim, so it should carry `user_id` + any targeting attrs).
   */
  attributes?: AttributesFn<U>;
}

/**
 * Configure the SDK once at app boot, then evaluate per user with
 * `new Client(user)`. Builds the process-wide {@link Engine} (the
 * /sdk/evaluate-backed browser client) and registers the `attributes`
 * transform. The first call wins; later calls reuse the existing engine
 * (mirrors {@link shipeasy}).
 *
 * ```ts
 * import { configure, Client } from "@shipeasy/sdk/client";
 *
 * configure({
 *   clientKey: process.env.NEXT_PUBLIC_SHIPEASY_CLIENT_KEY!,
 *   attributes: (u: MyUser) => ({ user_id: u.id, plan: u.plan }),
 * });
 *
 * const flags = new Client(currentUser);
 * await flags.ready();
 * if (flags.getFlag("new_checkout")) { ... }
 * ```
 *
 * Returns a cleanup function (same as {@link shipeasy}) that removes the
 * devtools listeners — call it on teardown.
 */
export function configure<U = unknown>(opts: ConfigureOptions<U>): () => void {
  const { attributes, ...clientConfig } = opts;
  _attributes = (attributes as AttributesFn) ?? _identityAttributes;
  // Don't auto-identify the anonymous visitor here — `new Client(user)` drives
  // identify with the bound, transformed attributes. (autoIdentify can still be
  // forced on via opts for the bare anon case.)
  return shipeasy({ autoIdentify: false, ...clientConfig });
}

/** Test seam: reset the registered attribute transform. */
export function _resetConfigureForTests(): void {
  _attributes = _identityAttributes;
}

/**
 * A user-bound evaluation handle for the browser. Construct one for the current
 * visitor — it's cheap (it delegates to the single {@link Engine} built by
 * {@link configure}); it does NOT open its own connection. The configured
 * `attributes` transform runs once here and the result is `identify()`-ed into
 * the engine (fire-and-forget, since identify is async).
 *
 * Because the browser is single-user, all bound handles share the engine's
 * latest eval result. Use {@link Client.ready} to await the first evaluation.
 *
 * ```ts
 * const flags = new Client(currentUser);
 * await flags.ready();
 * flags.getFlag("new_checkout");                  // no user arg — bound at construction
 * flags.getExperiment("price_test", { price: 9 });
 * ```
 */
export class Client<U = unknown> {
  private readonly engine: Engine;
  /** The resolved attribute bag this handle evaluates against. */
  readonly attributes: User;
  private readonly _identify: Promise<void>;

  constructor(user: U) {
    const engine = getShipeasyClient();
    if (!engine) {
      throw new Error(
        "[shipeasy] new Client(user) called before configure({ clientKey }). " +
          "Call configure() once at app boot from @shipeasy/sdk/client.",
      );
    }
    this.engine = engine;
    this.attributes = _attributes(user);
    // Kick off identify with the bound attributes (fire-and-forget — identify
    // is async, getFlag reflects the latest resolved eval). Callers who need the
    // first round-trip can `await client.ready()`.
    this._identify = this.engine.identify(this.attributes).catch((err) => {
      logger.warn("[shipeasy] Client identify failed:", String(err));
    });
  }

  /** Resolves once the engine's identify() for this user has completed. */
  ready(): Promise<void> {
    return this._identify;
  }

  getFlag(name: string, defaultValue = false): boolean {
    return safeRun("Client.getFlag", defaultValue, () => this.engine.getFlag(name, defaultValue));
  }

  getFlagDetail(name: string): FlagDetail {
    return safeRun<FlagDetail>("Client.getFlagDetail", { value: false, reason: "CLIENT_NOT_READY" }, () =>
      this.engine.getFlagDetail(name),
    );
  }

  getConfig<T = unknown>(name: string, decode?: (raw: unknown) => T): T | undefined;
  getConfig<T = unknown>(name: string, opts: GetConfigOptions<T>): T;
  getConfig<T = unknown>(
    name: string,
    decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>,
  ): T | undefined {
    return safeRun<T | undefined>("Client.getConfig", undefined, () =>
      this.engine.getConfig(name, decodeOrOpts as GetConfigOptions<T>),
    );
  }

  /**
   * Assign the visitor within a universe: `client.universe("checkout").assign()`.
   * A universe is a mutual-exclusion pool, so the visitor lands in ≤1 experiment;
   * returns an {@link Assignment} (`.group` / `.get(field, fallback)`) and
   * auto-logs one exposure when enrolled. Replaces the removed `getExperiment`.
   *
   * Pass the universe's param shape to type `.get()`:
   * `client.universe<{ button_color: string }>("checkout")`.
   */
  universe<P = Record<string, unknown>>(
    name: string,
  ): { assign(opts?: { logExposure?: boolean }): Assignment<P> } {
    return {
      assign: (opts): Assignment<P> =>
        safeRun<Assignment<P>>(
          "Client.universe.assign",
          new AssignmentImpl(null, null, {}) as Assignment<P>,
          () => this.engine.universe<P>(name).assign(opts),
        ),
    };
  }

  /** Read a killswitch (not user-bound; mirrors {@link Engine.getKillswitch}). */
  getKillswitch(name: string, switchKey?: string): boolean {
    return safeRun("Client.getKillswitch", false, () => this.engine.getKillswitch(name, switchKey));
  }

  /**
   * Record a conversion/metric event for the bound (identified) user. Delegates
   * to {@link Engine.track} — so an experiment is end-to-end Client-only (no need
   * to drop down to the Engine to log a conversion). Fire-and-forget; no-op in
   * test mode.
   */
  track(eventName: string, props?: Record<string, unknown>): void {
    safeRun("Client.track", undefined, () => this.engine.track(eventName, props));
  }
}

// ---- see (structured error reporting) ----

export interface SeeApi {
  /**
   * Report a handled problem and its product consequence:
   *
   * ```ts
   * import { see } from "@shipeasy/sdk/client";
   *
   * try {
   *   await submitOrder(order);
   * } catch (e) {
   *   see(e).causes_the("checkout").to("use cached prices").extras({ order_id: order.id });
   * }
   * ```
   *
   * The chain dispatches on the next microtask, so the report ships
   * immediately after the statement (no `.send()` needed) into the errors
   * primitive — grouped by fingerprint, near-real-time timeseries. If you
   * don't know the consequence of an exception, don't catch it.
   */
  (problem: unknown): SeeChain;
  /**
   * Report a non-exception problem. Prefer passing a caught Error to `see()`
   * when one exists. The name is a stable identifier (it participates in the
   * issue fingerprint) — variable data goes in `.extras()`, never the name.
   *
   * ```ts
   * if (rows.length > LIMIT) {
   *   see.Violation("large query")
   *      .causes_the("search results").to("be trimmed").extras({ rows: rows.length });
   * }
   * ```
   */
  Violation(name: string): SeeViolationChain;
  /**
   * Mark an exception as expected control flow — auto-capture skips it and
   * nothing is reported. Say why with `.because()` (reason should start with
   * "because"); attach optional debug context with `.extras()`.
   *
   * ```ts
   * } catch (e) {
   *   see.ControlFlowException(e).because("because the blob wasn't an encoded Foo");
   *   return decodeAsBar(blob);
   * }
   * ```
   */
  ControlFlowException(err: unknown): SeeControlFlowChain;
}

// see() ambient extras (addExtras / clearExtras).
//
// Scoping design (browser): a single module-level buffer. The browser SDK
// serves ONE user per page, so there is no concurrency to isolate — an
// AsyncLocalStorage would only add weight and doesn't exist in the DOM. Every
// see() report on the page merges the buffer in until you clear it; call
// `clearExtras()` on a client-side route change if you don't want it to persist.
const _seeExtrasStore = createObjectExtrasStore();

/**
 * Attach ambient context that merges into EVERY {@link see} report that fires
 * later on this page — from any layer, not just the catch block:
 *
 * ```ts
 * addExtras({ route: "/checkout", cart_id: cart.id });
 * // ...later...
 * try { pay(); } catch (e) {
 *   see(e).causes_the("checkout").to("show a retry"); // carries route + cart_id
 * }
 * ```
 *
 * Module-level (one user per page). A chained `.extras` / `.to` extra of the
 * same key overrides an ambient one. Call {@link clearExtras} on a route change
 * to reset it. Never throws.
 */
export function addExtras(extras: SeeExtras): void {
  try {
    _seeExtrasStore.add(extras);
  } catch {
    /* ambient extras are best-effort — never throw into product code */
  }
}

/** Drop the ambient extras buffer for this page. */
export function clearExtras(): void {
  try {
    _seeExtrasStore.clear();
  } catch {
    /* best-effort */
  }
}

function dispatchSee(
  problem: unknown,
  consequence: Consequence,
  extras: SeeExtras | undefined,
  kind?: SeeKind,
): void {
  if (!_client) {
    logger.warn("[shipeasy] see() called before shipeasy({ clientKey }) — error dropped");
    return;
  }
  // Merge the ambient buffer UNDER the chain's own extras (chain wins on a key
  // collision). Read at flush time so extras buffered anywhere on the page
  // attach to this report.
  const merged = mergeAmbientExtras(extras, _seeExtrasStore.current());
  _client.reportError(problem, consequence, merged, kind);
}

/**
 * Structured error reporter — the whole grammar hangs off this one import.
 * Safe to import anywhere; a call before `shipeasy({ clientKey })` warns and
 * drops (never throws).
 */
export const see: SeeApi = Object.assign(
  (problem: unknown): SeeChain => startSeeChain(() => problem, dispatchSee),
  {
    Violation: (name: string): SeeViolationChain => startSeeViolationChain(name, dispatchSee),
    ControlFlowException: (err: unknown): SeeControlFlowChain => startControlFlowChain(err),
  },
);

// ---- i18n label helpers (formerly @shipeasy/i18n-core) ----
//
// The marker constants + encoder live in ../i18n-markers (a zero-dependency
// module) so the browser devtools overlay can import them without pulling
// this whole client into its bundle. Re-exported here unchanged — the public
// surface of @shipeasy/sdk/client is identical.

export {
  LABEL_MARKER_START,
  LABEL_MARKER_SEP,
  LABEL_MARKER_END,
  LABEL_MARKER_RE,
  encodeLabelMarker,
} from "../i18n-markers";
import { LABEL_MARKER_RE, encodeLabelMarker } from "../i18n-markers";
import { createI18nFormat, localeFromProfile, type I18nFormat } from "./i18n-format";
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

export type I18nVariables = Record<string, string | number | null | undefined>;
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

// Hoisted so the RegExp object isn't re-allocated per call. Used only with
// String.prototype.replace, which resets lastIndex around each call, so reusing
// this global-flag instance is safe (no stateful .exec reentrancy here).
const _INTERP_RE = /\{\{(\w+)\}\}/g;

function interpolate(raw: string, variables?: I18nVariables): string {
  // Fast path: no variables, or the string has no `{{` token at all — skip the
  // regex engine entirely. Most labels carry no placeholder, and indexOf is a
  // cheap native scan versus compiling/running the pattern on every render.
  if (!variables || raw.indexOf("{{") === -1) return raw;
  return raw.replace(_INTERP_RE, (placeholder, k) => {
    const v = variables[k];
    return v != null ? String(v) : placeholder;
  });
}

// ---- Plurals ----
//
// Two ways to pluralize, both keyed off `variables.count` (a finite number):
//
//   1. Suffix keys — `t("q.count", "{{count}} questions", { count })` first
//      looks up `q.count.<category>` (category from Intl.PluralRules for the
//      active locale: zero/one/two/few/many/other), then `q.count.other`, then
//      `q.count` itself. Russian ships `q.count.one` / `.few` / `.many`.
//   2. ICU plural blocks inside any value or fallback —
//      `{count, plural, =0 {none} one {# question} other {# questions}}`.
//      `#` is the count; `=N` exact matches win over the category.
//
// Both work with no dashboard/storage change: suffix keys are ordinary keys and
// ICU text is an ordinary string value.

const _pluralRulesCache = new Map<string, Intl.PluralRules>();

function _pluralCategory(locale: string | null | undefined, n: number): string {
  const loc = (locale || "en").split(":")[0] || "en";
  let rules = _pluralRulesCache.get(loc);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(loc);
    } catch {
      // Unknown/malformed locale tag — English rules beat throwing in render.
      rules = new Intl.PluralRules("en");
    }
    _pluralRulesCache.set(loc, rules);
  }
  return rules.select(n);
}

function _pluralCount(variables?: I18nVariables): number | undefined {
  const c = variables?.count;
  return typeof c === "number" && Number.isFinite(c) ? c : undefined;
}

// Read a balanced `{...}` starting at `open` (which must be `{`). Returns the
// inner text and the index just past the closing brace, or null if unbalanced.
function _readBraced(s: string, open: number): { body: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: s.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

const _ICU_PLURAL_HEAD_RE = /\{\s*(\w+)\s*,\s*plural\s*,/g;

/**
 * Expand ICU `{var, plural, …}` blocks. Blocks whose variable isn't a finite
 * number, or that don't parse, are left verbatim.
 */
function _formatPlurals(
  text: string,
  variables: I18nVariables | undefined,
  locale: string | null | undefined,
): string {
  if (!variables || text.indexOf("plural") === -1) return text;
  let out = "";
  let last = 0;
  _ICU_PLURAL_HEAD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = _ICU_PLURAL_HEAD_RE.exec(text)) !== null) {
    const start = m.index;
    const block = _readBraced(text, start);
    const v = variables[m[1]];
    if (!block || typeof v !== "number" || !Number.isFinite(v)) continue;
    // Parse `selector {branch}` pairs after the `var, plural,` head.
    const branches = new Map<string, string>();
    const spec = block.body.slice(m[0].length - 1);
    let i = 0;
    let ok = true;
    while (i < spec.length) {
      while (i < spec.length && /\s/.test(spec[i])) i++;
      if (i >= spec.length) break;
      const selStart = i;
      while (i < spec.length && spec[i] !== "{" && !/\s/.test(spec[i])) i++;
      const selector = spec.slice(selStart, i);
      while (i < spec.length && /\s/.test(spec[i])) i++;
      const br = spec[i] === "{" ? _readBraced(spec, i) : null;
      if (!selector || !br) {
        ok = false;
        break;
      }
      branches.set(selector, br.body);
      i = br.end;
    }
    if (!ok) continue;
    const chosen =
      branches.get(`=${v}`) ?? branches.get(_pluralCategory(locale, v)) ?? branches.get("other");
    if (chosen === undefined) continue;
    out +=
      text.slice(last, start) + _formatPlurals(chosen, variables, locale).replace(/#/g, String(v));
    last = block.end;
    _ICU_PLURAL_HEAD_RE.lastIndex = block.end;
  }
  return last === 0 ? text : out + text.slice(last);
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
  // Plural suffix keys: with a numeric `count`, prefer `key.<category>` then
  // `key.other` before the bare key (see "Plurals" above).
  const n = _pluralCount(variables);
  if (n !== undefined) {
    const cat = _pluralCategory(_currentI18nLocale(), n);
    const candidates = cat === "other" ? [`${key}.other`] : [`${key}.${cat}`, `${key}.other`];
    for (const k of candidates) {
      const v = _resolveTranslationExact(k, variables);
      if (v !== undefined) return v;
    }
  }
  return _resolveTranslationExact(key, variables);
}

/** Interpolate a fallback string, expanding any ICU plural blocks. */
function _renderFallback(fallback: string, variables?: I18nVariables): string {
  return _formatPlurals(interpolate(fallback, variables), variables, _currentI18nLocale());
}

function _resolveTranslationExact(key: string, variables?: I18nVariables): string | undefined {
  const v = _lookupTranslation(key, variables);
  return v === undefined ? undefined : _formatPlurals(v, variables, _currentI18nLocale());
}

function _lookupTranslation(key: string, variables?: I18nVariables): string | undefined {
  if (typeof window !== "undefined" && window.i18n) {
    const v = window.i18n.t(key, variables as Record<string, string | number> | undefined);
    return v === key ? undefined : v;
  }
  const store = getSSRI18nStore();
  if (store?.strings[key]) return interpolate(store.strings[key], variables);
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
