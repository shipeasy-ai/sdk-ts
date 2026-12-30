// Shipeasy browser SDK — core.
//
// Core owns the shared infrastructure only: client key, base URL, env, the
// network gate, logging, usage telemetry + internal error reporting, identity
// (anonymous id, identify()), the shared `/collect` buffer, the SSR bootstrap
// reader, the devtools bridge + loader, the `Client` handle and the module
// registry. Every feature (flags, experiments, events, errors, i18n, bug
// reports) is a module in its own file and entry point; core imports their
// TYPES only, so loading core never pulls a module into your bundle.
// `@shipeasy/sdk/client` is the all-in-one barrel.

import { Telemetry, DEFAULT_TELEMETRY_URL } from "../telemetry";
import { isProductionEnv } from "../env";
import { setConfiguredCookieDomain } from "../devtools-contract/cookie-domain";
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
import type { Consequence, SeeExtras, SeeKind } from "../see/core";
import { AssignmentImpl } from "./assignment";
import { ANON_ID_KEY, EventBuffer } from "./buffer";
import { dispatchWindow, hasDomEvents } from "./dom";
import type { ErrorsState } from "./errors";
import type { EventsState } from "./events";
import type { ExperimentsState } from "./experiments";
import type { FlagsState } from "./flags";
import type { ReleaseState } from "./release";
import type {
  AnonymousStore,
  Assignment,
  AutoCollectGroups,
  BootstrapPayload,
  EngineEnv,
  EngineOptions,
  EvalResponse,
  FlagDetail,
  GetConfigOptions,
  ShipeasySdkBridge,
  User,
} from "./types";

declare global {
  interface Window {
    i18n?: {
      t: (key: string, vars?: Record<string, string | number>) => string;
      ready: (cb: () => void) => void;
      on: (event: "update", cb: () => void) => () => void;
      locale: string | null;
      /** Set by a loader whose t() formats ICU messages (and suffix-key plurals) itself. */
      icu?: number;
    };
  }
}

// Reported as `sdk_version` on every see() event. Keep equal to package.json
// `version` — src/__tests__/version.test.ts fails the build when they drift.
export const version = "9.10.0";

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

// ---- Modules ----

/** Every module name core knows. `release` is internal (the shared `/sdk/evaluate` result). */
export type ClientModuleName =
  | "release"
  | "flags"
  | "experiments"
  | "events"
  | "errors"
  | "i18n"
  | "bugReports";

/** What a module contributes to one engine. Every hook is optional. */
export interface ClientModuleInstance {
  /**
   * Runs on every identify() that reaches the network, in registration order,
   * after core has updated the identity. `isCurrent()` turns false once a newer
   * identify() has started — drop stale work then. A throw rejects identify().
   */
  onIdentify?(user: User, isCurrent: () => boolean): Promise<void> | void;
  /** Runs once from `shipeasy()` / `configure()` with the full config. */
  onConfigure?(opts: ShipeasyClientConfig): void;
  /** Release timers / listeners. */
  destroy?(): void;
}

/**
 * A module you pass to `shipeasy({ modules: [...] })` / `configure({ modules })`.
 * Import each from its own entry point — `flagsModule` from
 * `@shipeasy/sdk/client/flags`, `errorsModule` from `@shipeasy/sdk/client/errors`,
 * and so on — so code for modules you don't use never reaches your bundle.
 */
export interface ClientModule<I extends object = object> {
  readonly name: ClientModuleName;
  /** Modules registered (once) before this one. */
  readonly requires?: readonly ClientModule[];
  create(engine: Engine): I;
}

const _warnedMissing = new Set<string>();

/**
 * Log ONE warning (per module + API) that `api` was called while its module is
 * not configured. The caller then returns its "not ready" default — a missing
 * module never throws.
 */
export function warnMissingModule(module: ClientModuleName, api: string): void {
  const key = `${module}:${api}`;
  if (_warnedMissing.has(key)) return;
  _warnedMissing.add(key);
  const path = module === "bugReports" ? "bug-reports" : module;
  logger.warn(
    `[shipeasy] ${api}() needs the ${module} module — add ${module}Module from ` +
      `@shipeasy/sdk/client/${path} to shipeasy({ modules: [...] }). Returning the default.`,
  );
}

/** @internal Test hook: forget which missing-module warnings were already logged. */
export function _resetMissingModuleWarningsForTests(): void {
  _warnedMissing.clear();
}

/** The configured module's state, for helpers that must fail loudly (`overrideFlag`, …). */
export function requireModule<I extends object>(mod: ClientModule<I>, fn: string): I {
  const engine = getShipeasyClient();
  if (!engine) {
    throw new Error(`[shipeasy] ${fn}(...) called before shipeasy({ clientKey }) / configure().`);
  }
  const state = engine.module(mod);
  if (!state) {
    throw new Error(
      `[shipeasy] ${fn}(...) needs the ${mod.name} module — add it to shipeasy({ modules: [...] }).`,
    );
  }
  return state;
}

/**
 * The browser SDK instance: shared config, identity, the `/collect` buffer and
 * the registered modules.
 *
 * An internal detail — apps use `shipeasy()` / `configure()` and
 * `new Client(user)`. Kept public for advanced and back-compat use; its read
 * methods delegate to the registered module and return the "not ready" default
 * (with one warning) when that module isn't configured.
 */
export class Engine {
  /**
   * Modules used when {@link EngineOptions.modules} is omitted. Empty from
   * `@shipeasy/sdk/client/core`; the all-in-one `@shipeasy/sdk/client` entry
   * sets it to every module on load.
   */
  static defaultModules: readonly ClientModule[] = [];

  readonly options: EngineOptions;
  readonly sdkKey: string;
  readonly baseUrl: string;
  readonly env: EngineEnv;
  readonly privateAttributes: readonly string[];
  readonly autoGuardrailGroups: AutoCollectGroups;
  readonly autoCollectAlways: boolean;
  // Master network gate — false ⇒ the SDK never touches the network. Defaults to
  // environment-derived (prod-on), forced false by testMode.
  readonly networkEnabled: boolean;
  // Convenience inverse of networkEnabled — the "no network at all" state every
  // /sdk/evaluate, /collect and telemetry gate keys on. testMode implies offline.
  readonly offline: boolean;
  readonly buffer: EventBuffer;
  readonly telemetry: Telemetry;
  private _anonId: string;
  // Resolves once a caller-supplied anonymousStore has been consulted (persisted
  // id adopted, or the minted id written back). identify() awaits it so the
  // stable id is settled before the first /sdk/evaluate. null when no store.
  private anonReady: Promise<void> | null = null;
  private _userId = "";
  private readonly instances = new Map<ClientModuleName, ClientModuleInstance>();
  private listeners = new Set<() => void>();
  private overrideListenerInstalled = false;
  // Monotonic counter so a later identify() always wins even if its /sdk/evaluate
  // response races and lands before an earlier in-flight call's response.
  private identifySeq = 0;
  // Test mode: built by `Engine.forTesting()`. When set, identify()
  // never fetches, track() is a no-op, telemetry is off, and the client is
  // already ready with an empty eval result.
  private readonly testMode: boolean;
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
    this.options = opts;
    this.sdkKey = opts.sdkKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.shipeasy.ai").replace(/\/$/, "");
    this.env = opts.env ?? "prod";
    this.testMode = opts.testMode === true;
    // Environment-derived egress default: ON in prod, OFF elsewhere. In the
    // browser there's usually no native NODE_ENV, so `env` (default "prod") is
    // the signal. testMode always forces offline.
    const prod = isProductionEnv(this.env);
    setConfiguredCookieDomain(opts.overrideCookieDomain);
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
    // `__auto_*` metric events (the events module); errors correlation is the
    // errors module's. Callers opt out by passing `autoGuardrails: false` or by
    // narrowing per-group via `autoGuardrailGroups`.
    const autoGuardrails = opts.autoGuardrails !== false;
    this.autoCollectAlways = opts.autoCollectAlways === true;
    this.privateAttributes = opts.privateAttributes ?? [];
    const g = opts.autoGuardrailGroups ?? {};
    this.autoGuardrailGroups = {
      vitals: g.vitals ?? autoGuardrails,
      errors: g.errors ?? autoGuardrails,
      engagement: g.engagement ?? autoGuardrails,
    };
    this._anonId = getOrCreateAnonId();
    // Adopt the server's identify() result off the bootstrap tag: show it as the
    // current user immediately, and remember it so a matching client identify()
    // short-circuits (see identify()). A `user_id` here means SSR already
    // bucketed as this user, so we take it as the current identity too.
    const bootUser = getBootstrap()?.user;
    if (bootUser && (bootUser.user_id || Object.keys(bootUser).length > 0)) {
      this.bootstrapUser = bootUser;
      this.lastUser = { ...bootUser };
      if (bootUser.user_id !== undefined) this._userId = bootUser.user_id;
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
    if (!this.offline) void this.buffer.flushPendingAlias();
    const modules = opts.modules ?? Engine.defaultModules;
    // Core entry + no `modules` list = an SDK that answers nothing. Say so once
    // (an explicit `modules: []` is deliberate and stays quiet).
    if (!opts.modules && modules.length === 0)
      logger.warn(
        "[shipeasy] no modules configured — pass shipeasy({ modules: [...] }) with the modules " +
          "you import from @shipeasy/sdk/client/<module>, or import @shipeasy/sdk/client for all of them.",
      );
    for (const mod of modules) this.register(mod);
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

  private register(mod: ClientModule): void {
    if (this.instances.has(mod.name)) return;
    for (const dep of mod.requires ?? []) this.register(dep);
    this.instances.set(mod.name, mod.create(this) as ClientModuleInstance);
  }

  /** The registered state of `mod`, or undefined when it isn't configured. */
  module<I extends object>(mod: ClientModule<I>): I | undefined {
    return this.instances.get(mod.name) as I | undefined;
  }

  /** @internal Look a module up by name (core never imports module code). */
  moduleByName<I extends object>(name: ClientModuleName): I | undefined {
    return this.instances.get(name) as I | undefined;
  }

  /** True when `name` is configured on this engine. */
  hasModule(name: ClientModuleName): boolean {
    return this.instances.has(name);
  }

  /** The anonymous id (stable for the tab / persisted via anonymousStore). */
  get anonId(): string {
    return this._anonId;
  }

  /** The identified user id, or "" while anonymous. */
  get userId(): string {
    return this._userId;
  }

  /** @internal Run every module's `onConfigure` hook (from `shipeasy()`). */
  configureModules(opts: ShipeasyClientConfig): void {
    for (const inst of this.instances.values()) inst.onConfigure?.(opts);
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
    const flags = () => this.moduleByName<FlagsState>("flags");
    const exps = () => this.moduleByName<ExperimentsState>("experiments");
    return {
      getFlag: (n) => this.getFlag(n),
      // Devtools reads assignments by experiment name straight off the eval
      // result (the public read path is universe-first; this is display-only).
      getExperiment: (n) => this.experimentEntry(n),
      getConfig: (n) => this.getConfig(n),
      getUser: () => this.lastUser,
      identify: (user) => this.identify(user),
      getOverrides: (): DevtoolsOverridesSnapshot => ({
        flags: Object.fromEntries(flags()?.flagOverrides ?? []),
        configs: Object.fromEntries(flags()?.configOverrides ?? []),
        experiments: Object.fromEntries(
          Array.from(exps()?.overrides ?? [], ([n, o]) => [n, o.group] as const),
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
        // defaults. The overlay passes the chosen variant's params; omit →
        // defaults only.
        this.overrideExperiment(n, group, params ?? {});
        overrideEvent(`experiment ${n}`, group);
      },
      removeOverride: (kind, name) => {
        if (kind === "flag") flags()?.flagOverrides.delete(name);
        else if (kind === "config") flags()?.configOverrides.delete(name);
        else exps()?.overrides.delete(name);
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

  private experimentEntry(name: string): { inExperiment: boolean; group: string } {
    const entry = this.moduleByName<ReleaseState>("release")?.result?.experiments[name];
    return { inExperiment: entry?.inExperiment ?? false, group: entry?.group ?? "control" };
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
        this._anonId = stored;
      } else {
        await store.set(ANON_ID_KEY, this._anonId);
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
      if (user.user_id !== undefined) this._userId = user.user_id;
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
      if (user.user_id !== undefined) this._userId = user.user_id;
      this.lastUser = { ...collectBrowserAttrs(), anonymous_id: this._anonId, ...user };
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
    const isCurrent = () => seq === this.identifySeq;
    const prevUserId = this._userId;
    // Override caller-supplied user fields onto whatever was set by previous
    // identify()s — last call wins. anonId is held separately and never
    // touched by this path, so it stays stable for the lifetime of the tab.
    if (user.user_id !== undefined) this._userId = user.user_id;

    // Stitch anonymous → identified user in analysis
    if (this._anonId && this._userId && this._userId !== prevUserId) {
      await this.buffer.alias(this._anonId, this._userId);
    }

    // Always include anonymous_id so the worker can hash users into rollouts /
    // universes even when the caller hasn't identified yet. Auto-collected
    // browser attrs (locale, timezone, path, screen, referrer, user_agent)
    // populate before caller-supplied fields, so callers always win.
    const userPayload: User = {
      ...collectBrowserAttrs(),
      anonymous_id: this._anonId,
      ...user,
    };
    this.lastUser = { ...userPayload };
    // Modules run in registration order (`release` — the /sdk/evaluate fetch —
    // first). Drop stale results: a newer identify() has already started and
    // its result will replace ours, so don't notify or install guardrails either.
    for (const inst of this.instances.values()) {
      if (!inst.onIdentify) continue;
      await inst.onIdentify(userPayload, isCurrent);
      if (!isCurrent()) return;
    }
    this.emitDevtoolsEvent("evaluate", "identify", this._userId || "anonymous");
    this.notify();
  }

  /** Report a structured error (the errors module). Flushes immediately. */
  reportError(
    problem: unknown,
    consequence: Consequence,
    extras?: SeeExtras,
    kind?: SeeKind,
    correlationId?: string,
  ): void {
    const s = this.moduleByName<ErrorsState>("errors");
    if (!s) return warnMissingModule("errors", "see");
    s.reportError(problem, consequence, extras, kind, correlationId);
  }

  /**
   * True once flag / experiment values are available (the first /sdk/evaluate
   * landed, or bootstrap / offline seeded them). Always true when neither the
   * flags nor the experiments module is configured — there is nothing to wait for.
   */
  get ready(): boolean {
    const release = this.moduleByName<ReleaseState>("release");
    return release ? release.result !== null : true;
  }

  /** Project devtools capabilities from the last eval, or `null` before the
   *  first eval lands. Reactive via {@link subscribe}. */
  get devtoolsCapabilities(): DevtoolsCapabilities | null {
    const result = this.moduleByName<ReleaseState>("release")?.result;
    if (!result) return null;
    return { allowPublicTickets: result.devtools?.allow_public_tickets === true };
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
    const release = this.moduleByName<ReleaseState>("release");
    if (release) release.result = data;
  }

  // ---- Delegating reads (back-compat surface; prefer `new Client(user)`) ----

  private flagsState(api: string): FlagsState | undefined {
    const s = this.moduleByName<FlagsState>("flags");
    if (!s) warnMissingModule("flags", api);
    return s;
  }

  /** Force `getFlag(name)` to return `value`, ignoring URL overrides + eval. */
  overrideFlag(name: string, value: boolean): void {
    this.flagsState("overrideFlag")?.flagOverrides.set(name, value);
  }

  /** Force `getConfig(name)` to return `value`, ignoring URL overrides + eval. */
  overrideConfig(name: string, value: unknown): void {
    this.flagsState("overrideConfig")?.configOverrides.set(name, value);
  }

  /** Force a universe assignment onto `group` of experiment `name`. */
  overrideExperiment(name: string, group: string, params: Record<string, unknown>): void {
    const s = this.moduleByName<ExperimentsState>("experiments");
    if (!s) return warnMissingModule("experiments", "overrideExperiment");
    s.overrides.set(name, { group, params });
  }

  /** Remove every programmatic override set via the override* methods. */
  clearOverrides(): void {
    this.moduleByName<FlagsState>("flags")?.clearOverrides();
    this.moduleByName<ExperimentsState>("experiments")?.overrides.clear();
  }

  /**
   * The value a gate is FORCED to, if anything forces it: a programmatic or
   * devtools override first, then a `?se_gate_` / `?se_ks_` URL override.
   * @internal — the precedence seam `flags.get` shares with {@link getFlagDetail}.
   */
  forcedFlag(name: string): boolean | undefined {
    return this.moduleByName<FlagsState>("flags")?.forcedFlag(name);
  }

  getFlagDetail(name: string): FlagDetail {
    return this.flagsState("getFlagDetail")?.getFlagDetail(name) ?? {
      value: false,
      reason: "CLIENT_NOT_READY",
    };
  }

  getFlag(name: string, defaultValue = false): boolean {
    return this.flagsState("getFlag")?.getFlag(name, defaultValue) ?? defaultValue;
  }

  getConfig<T = unknown>(name: string, decode?: (raw: unknown) => T): T | undefined;
  getConfig<T = unknown>(name: string, opts: GetConfigOptions<T>): T;
  getConfig<T = unknown>(
    name: string,
    decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>,
  ): T | undefined {
    const s = this.flagsState("getConfig");
    if (s) return s.getConfig(name, decodeOrOpts);
    const opts = typeof decodeOrOpts === "object" ? decodeOrOpts : undefined;
    return opts && "defaultValue" in opts ? opts.defaultValue : undefined;
  }

  /**
   * Assign the visitor within a universe: `universe("checkout").assign()`. A
   * universe is a mutual-exclusion pool, so the visitor lands in ≤1 experiment;
   * the returned {@link Assignment} exposes `.group` / `.get(field, fallback)`
   * and auto-logs one exposure when enrolled (unless `disableAutoExposure` or
   * `assign({ logExposure: false })`).
   */
  universe<P = Record<string, unknown>>(
    name: string,
  ): { assign(opts?: { logExposure?: boolean }): Assignment<P> } {
    return {
      assign: (opts) => {
        const s = this.moduleByName<ExperimentsState>("experiments");
        if (!s) {
          warnMissingModule("experiments", "universe().assign");
          return new AssignmentImpl(null, null, {}) as Assignment<P>;
        }
        return s.assignUniverse(name, opts) as Assignment<P>;
      },
    };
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
      getExperiment: (n) => this.experimentEntry(n),
      getConfig: (n) => this.getConfig(n),
      getKillswitch: (n) => this.getKillswitch(n),
      user: this.lastUser,
    };
    (window as unknown as { __shipeasy?: ShipeasySdkBridge }).__shipeasy = bridge;
    dispatchWindow("se:state:update");
    return bridge;
  }

  track(eventName: string, props?: Record<string, unknown>): void {
    const s = this.moduleByName<EventsState>("events");
    if (!s) return warnMissingModule("events", "track");
    s.track(eventName, props);
  }

  /** Drop caller-marked private attributes from an outbound props bag. */
  stripPrivate(props: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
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
    return this.flagsState("getKillswitch")?.getKillswitch(name, switchKey) ?? false;
  }

  async flush(): Promise<void> {
    await this.buffer.flushAsync();
  }

  destroy(): void {
    this.buffer.flush();
    this.buffer.destroy();
    this.listeners.clear();
    this.devtoolsEventListeners.clear();
    for (const inst of this.instances.values()) inst.destroy?.();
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

export function readParam(canonical: string, legacy?: string): string | null {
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

export function isDevtoolsRequested(): boolean {
  if (typeof window === "undefined" || !window.location) return false;
  const p = new URLSearchParams(window.location.search);
  return p.has("se") || p.has("se_devtools") || p.has("se-devtools");
}

// ---- Devtools bridge + loader ----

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
   * The modules to run (see {@link EngineOptions.modules}). Omitted: all of
   * them from `@shipeasy/sdk/client`, none from `@shipeasy/sdk/client/core`.
   */
  modules?: readonly ClientModule[];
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
    modules: opts.modules,
  });
  // Module setup that needs the full config (e.g. the i18n module injects the
  // runtime loader with the client key).
  client.configureModules({ ...opts, baseUrl });
  notifyMounted();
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
  _devtoolsBundleInjected = false;
  for (const hook of _resetHooks) hook();
}

const _resetHooks = new Set<() => void>();

/** @internal A module registers module-level state to clear in {@link _resetShipeasyForTests}. */
export function _onResetForTests(hook: () => void): void {
  _resetHooks.add(hook);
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

export function getBootstrap(): BootstrapPayload | null {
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

/** @internal Whether hydration finished (see {@link notifyMounted}). */
export function isMountedAndReady(): boolean {
  return _mountedAndReady;
}

/**
 * Signal that the app has hydrated: reads stop answering from the SSR bootstrap
 * alone, and overrides apply. Called by `shipeasy()`; framework adapters call it
 * after hydration.
 */
export function notifyMounted(): void {
  _mountedAndReady = true;
  dispatchWindow("se:override:change");
}

// Listener set for the no-client case: lets FlagsBoundary subscribe to
// se:override:change events (dispatched by devtools on URL param changes).
const _standaloneListeners = new Set<() => void>();
let _standaloneOverrideWired = false;

/** @internal Subscribe without a configured client (devtools still triggers re-renders). */
export function subscribeStandalone(listener: () => void): () => void {
  _standaloneListeners.add(listener);
  wireStandaloneOverride();
  return () => _standaloneListeners.delete(listener);
}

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

