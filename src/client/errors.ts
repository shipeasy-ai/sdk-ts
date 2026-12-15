// Errors module (browser) — the `see()` family, ambient extras, and the
// fetch / XHR correlation that joins a browser error to the server error for
// the same request.
//
//   import { errorsModule, see } from "@shipeasy/sdk/client/errors";
//   shipeasy({ clientKey, modules: [errorsModule] });
//   see(err).causes_the("checkout").to("fail");

import { DEFAULT_TELEMETRY_URL } from "../telemetry";
import { logger } from "../logger";
import { getShipeasyClient, version, warnMissingModule, type ClientModule, type Engine } from "./core";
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
import type { User } from "./types";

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
export { isExpected };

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
  const engine = getShipeasyClient();
  if (!engine) {
    logger.warn("[shipeasy] see() called before shipeasy({ clientKey }) — error dropped");
    return;
  }
  const state = engine.module(errorsModule);
  if (!state) return warnMissingModule("errors", "see");
  const merged = mergeAmbientExtras(extras, _seeExtrasStore.current());
  state.reportError(problem, consequence, merged, kind);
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


/**
 * Patch `fetch` (and XHR) to stamp a same-origin correlation token on each
 * request, so a server `see()` for that request links to the browser's.
 */
function installFetchCorrelation(ignoreUrlPrefixes: string[]): void {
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

/** One engine's error reporter: builds see() events, spam-guards, sends now. */
export class ErrorsState {
  private readonly limiter = new SeeLimiter();
  private correlationInstalled = false;

  constructor(private readonly engine: Engine) {}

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
    const e = this.engine;
    if (e.offline) return; // no-op when the network is disabled
    try {
      // Auto-collected env (env.* keys) goes first; the developer's own
      // .extras({…}) win on any collision and take priority in the key budget.
      const enriched: SeeExtras = { ...collectSeeEnv(), ...extras };
      const ev = buildSeeEvent(
        problem,
        consequence,
        enriched,
        {
          side: "client",
          sdkVersion: version,
          env: e.env,
          url: typeof window !== "undefined" && window.location ? window.location.href : undefined,
          userId: e.userId || undefined,
          anonId: e.anonId,
        },
        kind,
        correlationId,
      );
      if (!this.limiter.shouldSend(ev)) return;
      e.buffer.sendNow([ev]);
    } catch {
      /* error reporting must never throw into product code */
    }
  }

  /** Install request correlation once, after the first identify (autoCollect `errors` group). */
  onIdentify(_user: User): void {
    if (this.correlationInstalled || !this.engine.autoGuardrailGroups.errors) return;
    this.correlationInstalled = true;
    if (typeof window === "undefined" || typeof PerformanceObserver === "undefined") return;
    installFetchCorrelation([`${this.engine.baseUrl}/`, DEFAULT_TELEMETRY_URL]);
  }
}

/** The errors module. Pass it to `shipeasy({ modules: [...] })`. */
export const errorsModule: ClientModule<ErrorsState> = {
  name: "errors",
  create: (engine) => new ErrorsState(engine),
};
