// Errors module — the `see()` family, ambient extras, request correlation.
//
//   import { errorsModule, see } from "@shipeasy/sdk/server/errors";
//   configure({ apiKey, modules: [errorsModule] });
//   see(err).causes_the("checkout").to("fail");

import { AsyncLocalStorage } from "node:async_hooks";

import { getShipeasyServerClient, version, warnMissingModule, type Engine, type ServerModule } from "./core";
import { logger } from "../logger";
import {
  buildSeeEvent,
  createObjectExtrasStore,
  isExpected,
  mergeAmbientExtras,
  SeeLimiter,
  startControlFlowChain,
  startSeeChain,
  startSeeViolationChain,
  type AmbientExtrasStore,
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

// see() correlation: a per-request token (minted client-side, sent up on the
// `X-SE-Correlation` header) parked in ALS so every server `see()` in the
// request auto-attaches it — joining the client + server issues across the
// network boundary the in-process `.cause` chain can't cross (see core.ts
// `findCausedBy`). Parked on a registry-shared Symbol so all of Next's bundle
// layers (RSC / SSR / edge / instrumentation) share ONE instance: the
// safety-net hook seeds it via `seeContext.run(...)`, `reportError` reads it.
// `run()` is used (not `enterWith`, which workerd lacks).
interface SeeCorrelationStore {
  correlationId?: string;
}
const _SEE_CORR_ALS_SYM = Symbol.for("@shipeasy/sdk:see-correlation-als");
type GlobalWithSeeALS = Record<symbol, unknown> & {
  [_SEE_CORR_ALS_SYM]?: AsyncLocalStorage<SeeCorrelationStore>;
};
export const seeContext: AsyncLocalStorage<SeeCorrelationStore> =
  ((globalThis as GlobalWithSeeALS)[_SEE_CORR_ALS_SYM] as
    | AsyncLocalStorage<SeeCorrelationStore>
    | undefined) ??
  ((globalThis as GlobalWithSeeALS)[_SEE_CORR_ALS_SYM] = new AsyncLocalStorage<SeeCorrelationStore>());

// see() ambient per-request extras (addExtras / clearExtras).
//
// Scoping design (server): the buffer is backed by AsyncLocalStorage so
// concurrent requests never bleed into each other. When there IS an active ALS
// store (a `seeExtrasContext.run(...)` frame — seeded by `runWithExtras`, and
// automatically wrapped around each request by the same safety-net hook that
// seeds the correlation store), `addExtras` writes into that request's own
// mutable buffer. When there is NO active ALS store (a bare script, a job with
// no request scope, or a runtime that lost the async context across a resource
// boundary), it falls back to a single module-level buffer — the least
// surprising behaviour for a non-request context, matching the browser side.
//
// Parked on a registry-shared Symbol (like the other ALS instances above) so
// every one of Next's bundle layers shares ONE instance. `run()` is used, never
// `enterWith` (workerd lacks it).
interface SeeExtrasStore {
  buffer: SeeExtras;
}
const _SEE_EXTRAS_ALS_SYM = Symbol.for("@shipeasy/sdk:see-extras-als");
type GlobalWithExtrasALS = Record<symbol, unknown> & {
  [_SEE_EXTRAS_ALS_SYM]?: AsyncLocalStorage<SeeExtrasStore>;
};
export const seeExtrasContext: AsyncLocalStorage<SeeExtrasStore> =
  ((globalThis as GlobalWithExtrasALS)[_SEE_EXTRAS_ALS_SYM] as
    | AsyncLocalStorage<SeeExtrasStore>
    | undefined) ??
  ((globalThis as GlobalWithExtrasALS)[_SEE_EXTRAS_ALS_SYM] = new AsyncLocalStorage<SeeExtrasStore>());

// Module-level fallback used only when no ALS store is active.
const _seeExtrasFallback: AmbientExtrasStore = createObjectExtrasStore();

/**
 * The ambient store the dispatch path reads/writes: prefers the current
 * request's ALS buffer, otherwise the module-level fallback. Best-effort — a
 * runtime without `node:async_hooks` support degrades to the fallback.
 */
const seeExtrasStore: AmbientExtrasStore = {
  add(extras: SeeExtras): void {
    if (!extras || typeof extras !== "object") return;
    let store: SeeExtrasStore | undefined;
    try {
      store = seeExtrasContext.getStore();
    } catch {
      /* no ALS — fall through to the module buffer */
    }
    if (store) {
      store.buffer = { ...store.buffer, ...extras };
    } else {
      _seeExtrasFallback.add(extras);
    }
  },
  current(): SeeExtras | undefined {
    let store: SeeExtrasStore | undefined;
    try {
      store = seeExtrasContext.getStore();
    } catch {
      store = undefined;
    }
    if (store) {
      return Object.keys(store.buffer).length > 0 ? { ...store.buffer } : undefined;
    }
    return _seeExtrasFallback.current();
  },
  clear(): void {
    let store: SeeExtrasStore | undefined;
    try {
      store = seeExtrasContext.getStore();
    } catch {
      store = undefined;
    }
    if (store) {
      store.buffer = {};
    } else {
      _seeExtrasFallback.clear();
    }
  },
};

/**
 * Attach ambient context that merges into EVERY {@link see} report firing later
 * in the same request/scope — from any layer, not just the catch block:
 *
 * ```ts
 * addExtras({ order_id: order.id, tenant: tenant.slug });
 * // ...later, deep in a service...
 * try { charge(order); } catch (e) {
 *   see(e).causes_the("checkout").to("use cached prices"); // carries order_id + tenant
 * }
 * ```
 *
 * Scoped per request via AsyncLocalStorage (concurrent requests never bleed)
 * when called inside a request scope — wrap a request with {@link runWithExtras}
 * (or rely on the SDK's request hook), otherwise it writes a module-level buffer
 * you clear yourself with {@link clearExtras}. A chained `.extras` / `.to` extra
 * of the same key overrides an ambient one. Never throws.
 */
export function addExtras(extras: SeeExtras): void {
  try {
    seeExtrasStore.add(extras);
  } catch {
    /* ambient extras are best-effort — never throw into product code */
  }
}

/** Drop the ambient extras buffer for the current request/scope. */
export function clearExtras(): void {
  try {
    seeExtrasStore.clear();
  } catch {
    /* best-effort */
  }
}

/**
 * Run `fn` inside a fresh ambient-extras scope so `addExtras(...)` calls made
 * within it (and any `see()` reports they enrich) are isolated to this scope and
 * cannot bleed into a concurrent request. Wrap each request handler with this
 * (or the framework equivalent) to get per-request `addExtras`; outside such a
 * scope, `addExtras` writes a module-level buffer instead. Returns whatever
 * `fn` returns.
 */
export function runWithExtras<T>(fn: () => T): T {
  return seeExtrasContext.run({ buffer: {} }, fn);
}

// Re-exported so a server error boundary (e.g. Next's onRequestError) can skip
// errors a handler already reported + marked via see.ControlFlowException.
export { isExpected };

export interface SeeApi {
  /**
   * Report a handled problem and its product consequence:
   *
   * ```ts
   * import { see } from "@shipeasy/sdk/server";
   *
   * try {
   *   await chargeCard(order);
   * } catch (e) {
   *   see(e).causes_the("payment").to("use the backup processor").extras({ order_id: order.id });
   *   await chargeViaBackup(order);
   * }
   * ```
   *
   * The chain dispatches on the next microtask — fire-and-forget into the
   * errors primitive (grouped by fingerprint, near-real-time timeseries).
   * If you don't know the consequence of an exception, don't catch it.
   */
  (problem: unknown): SeeChain;
  /**
   * Report a non-exception problem. Prefer passing a caught Error to `see()`
   * when one exists. The name is a stable identifier (it participates in the
   * issue fingerprint) — variable data goes in `.extras()`, never the name.
   *
   * ```ts
   * if (results.length > LIMIT) {
   *   see.Violation("large query")
   *      .causes_the("search results").to("be trimmed").extras({ rows: results.length });
   * }
   * ```
   */
  Violation(name: string): SeeViolationChain;
  /**
   * Mark an exception as expected control flow — documents the expectation and
   * reports nothing. Say why with `.because()` (reason should start with
   * "because"); attach optional debug context with `.extras()`.
   *
   * ```ts
   * see.ControlFlowException(e).because("because the metric may not exist yet");
   * ```
   */
  ControlFlowException(err: unknown): SeeControlFlowChain;
}

function dispatchSee(
  problem: unknown,
  consequence: Consequence,
  extras: SeeExtras | undefined,
  kind?: SeeKind,
): void {
  const engine = getShipeasyServerClient();
  if (!engine) {
    logger.warn("[shipeasy] see() called before shipeasy({ serverKey }) — error dropped");
    return;
  }
  const state = engine.module(errorsModule);
  if (!state) {
    warnMissingModule("errors", "see");
    return;
  }
  // Merge the ambient per-request buffer UNDER the chain's own extras (chain
  // wins on a key collision). Read at flush time so extras buffered anywhere in
  // the request attach to this report.
  const merged = mergeAmbientExtras(extras, seeExtrasStore.current());
  state.reportError(problem, consequence, merged, kind);
}

/**
 * Structured error reporter — the whole grammar hangs off this one import.
 * Safe to import anywhere; a call before `shipeasy({ serverKey })` warns and
 * drops (never throws).
 */
export const see: SeeApi = Object.assign(
  (problem: unknown): SeeChain => startSeeChain(() => problem, dispatchSee),
  {
    Violation: (name: string): SeeViolationChain => startSeeViolationChain(name, dispatchSee),
    ControlFlowException: (err: unknown): SeeControlFlowChain => startControlFlowChain(err),
  },
);

/** One engine's error reporter: builds see() events, spam-guards, sends. */
export class ErrorsState {
  private readonly limiter = new SeeLimiter();

  constructor(private readonly engine: Engine) {}

  /**
   * Report a structured error into the errors primitive. Fire-and-forget —
   * never blocks or throws into the request path. Spam-guarded by a 30s
   * dedup window + per-process cap.
   */
  reportError(problem: unknown, consequence: Consequence, extras?: SeeExtras, kind?: SeeKind): void {
    if (this.engine.offline) return; // no-op when the network is disabled
    try {
      // Ambient per-request correlation token (seeded by the safety-net hook).
      // Read here so `see()` stays vanilla — no caller ever passes an id.
      const correlationId = seeContext.getStore()?.correlationId;
      const ev = buildSeeEvent(
        problem,
        consequence,
        extras,
        { side: "server", sdkVersion: version, env: this.engine.env },
        kind,
        correlationId,
      );
      if (!this.limiter.shouldSend(ev)) return;
      this.engine.sendEvents([ev], "see()");
    } catch {
      /* error reporting must never throw into product code */
    }
  }
}

/** The errors module. Pass it to `configure({ modules: [...] })`. */
export const errorsModule: ServerModule<ErrorsState> = {
  name: "errors",
  create: (engine) => new ErrorsState(engine),
};
