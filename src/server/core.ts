// Shipeasy server SDK — core.
//
// Core owns the shared infrastructure only: key, base URL, env, the network
// gate, logging, usage telemetry + internal error reporting, user identity
// (attributes transform, anonymous id), the shared `/collect` transport, the
// `Client` handle, the module registry and the fetch/poll lifecycle. Every
// feature (flags, experiments, events, errors, i18n) is a module in its own
// file and entry point; core imports their TYPES only, so loading core never
// loads a module's code. `@shipeasy/sdk/server` is the all-in-one barrel.

import { Telemetry, DEFAULT_TELEMETRY_URL } from "../telemetry";
import { isDevOrTestEnv, isProductionEnv } from "../env";
import { logger, setLogLevel, safeRun, type LogLevel } from "../logger";
import { setInternalReportContext } from "../internal-report";
import type { OverrideMap } from "../overrides/cookie";
import { AssignmentImpl } from "./assignment";
import type { ErrorsState } from "./errors";
import type { EventsState } from "./events";
import type { ExperimentsState } from "./experiments";
import type { FlagsState } from "./flags";
import type { I18nForRequest, I18nState } from "./i18n";
import type { RulesState } from "./rules";
import type { Consequence, SeeExtras, SeeKind } from "../see/core";
import type {
  Assignment,
  BootstrapPayload,
  EngineEnv,
  EngineOptions,
  ExperimentResult,
  ExpsBlob,
  FlagDetail,
  FlagsBlob,
  GetConfigOptions,
  IdentityResolver,
  User,
} from "./types";

// Reported as `sdk_version` on every see() event. Keep equal to package.json
// `version` — src/__tests__/version.test.ts fails the build when they drift.
export const version = "9.10.0";

// ---- Modules ----

/** Every module name core knows. `rules` is internal (shared by flags + experiments). */
export type ServerModuleName = "rules" | "flags" | "experiments" | "events" | "errors" | "i18n";

/** What a module contributes to one engine. Every hook is optional. */
export interface ServerModuleInstance {
  /** Fetch this module's data (init + every poll tick). Resolves true when it changed. */
  refresh?(fromPoll: boolean): Promise<boolean>;
  /** Release timers / listeners. */
  destroy?(): void;
}

/**
 * A module you pass to `configure({ modules: [...] })` / `shipeasy({ modules })`.
 * Import each from its own entry point — `flagsModule` from
 * `@shipeasy/sdk/server/flags`, `errorsModule` from `@shipeasy/sdk/server/errors`,
 * and so on — so code for modules you don't use is never loaded.
 */
export interface ServerModule<I extends object = object> {
  readonly name: ServerModuleName;
  /** Modules registered (once) before this one. */
  readonly requires?: readonly ServerModule[];
  create(engine: Engine): I;
}

const _warnedMissing = new Set<string>();

/**
 * Log ONE warning (per module + API) that `api` was called while its module is
 * not configured. The caller then returns its "not ready" default — a missing
 * module never throws.
 */
export function warnMissingModule(module: ServerModuleName, api: string): void {
  const key = `${module}:${api}`;
  if (_warnedMissing.has(key)) return;
  _warnedMissing.add(key);
  const entry = module === "experiments" ? "experimentsModule" : `${module}Module`;
  logger.warn(
    `[shipeasy] ${api}() needs the ${module} module — add ${entry} from ` +
      `@shipeasy/sdk/server/${module} to configure({ modules: [...] }). Returning the default.`,
  );
}

/** @internal Test hook: forget which missing-module warnings were already logged. */
export function _resetMissingModuleWarningsForTests(): void {
  _warnedMissing.clear();
}

/**
 * The configured module's state, for test helpers (`overrideFlag`, …) that
 * must fail loudly rather than silently do nothing.
 */
export function requireModule<I extends object>(mod: ServerModule<I>, fn: string): I {
  const engine = getShipeasyServerClient();
  if (!engine) {
    throw new Error(
      `[shipeasy] ${fn}(...) called before configure({ apiKey }) (or a configureFor* sibling).`,
    );
  }
  const state = engine.module(mod);
  if (!state) {
    throw new Error(
      `[shipeasy] ${fn}(...) needs the ${mod.name} module — add it to configure({ modules: [...] }).`,
    );
  }
  return state;
}

function emptyBootstrap(): BootstrapPayload {
  return { flags: {}, configs: {}, experiments: {}, killswitches: {}, universes: {} };
}

// ---- Engine ----

/**
 * The process-wide SDK instance: shared config + the registered modules.
 *
 * An internal detail — apps use `configure()` / `shipeasy()` and
 * `new Client(user)`. Kept public for advanced and back-compat use; its read
 * methods delegate to the registered module and return the "not ready" default
 * (with one warning) when that module isn't configured.
 */
export class Engine {
  /**
   * Modules used when {@link EngineOptions.modules} is omitted. Empty from
   * `@shipeasy/sdk/server/core`; the all-in-one `@shipeasy/sdk/server` entry
   * sets it to every module on load.
   */
  static defaultModules: readonly ServerModule[] = [];

  readonly options: EngineOptions;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly env: EngineEnv;
  // The caller's explicit `env`, if any. Only this is sent as `?env=` — an
  // unset `env` must let the edge resolve the read env from the key's binding,
  // or a staging/dev server key silently reads prod (shipeasy #551).
  readonly explicitEnv: EngineEnv | undefined;
  readonly privateAttributes: readonly string[];
  // Master network gate — false ⇒ the SDK never touches the network (no fetch,
  // no track, no telemetry, no internal error reports). Defaults to
  // environment-derived (prod-on), forced false by testMode.
  readonly networkEnabled: boolean;
  // Convenience inverse of networkEnabled — the "no network at all" state that
  // every fetch/track/init gate keys on. `testMode` implies offline.
  readonly offline: boolean;
  readonly telemetry: Telemetry;
  // `se_ov_dev` read path: opted in AND non-production (testMode counts as
  // non-production). Decided once at construction; false => cookie never read.
  private readonly devOverridesOn: boolean;
  private readonly instances = new Map<ServerModuleName, ServerModuleInstance>();
  private pollInterval = 30;
  private pendingPollInterval: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;
  private initOncePending: Promise<void> | null = null;
  // Change listeners fired after a background poll returns NEW data (200, not
  // 304). Never fired in testMode/offline (no polling happens there).
  private readonly changeListeners = new Set<() => void>();

  constructor(opts: EngineOptions) {
    // Apply the log level first so anything the constructor (or an early
    // fire-and-forget fetch) logs already honours the caller's preference.
    setLogLevel(opts.logLevel);
    this.options = opts;
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://cdn.shipeasy.ai").replace(/\/$/, "");
    this.explicitEnv = opts.env;
    this.env = opts.env ?? "prod";
    this.privateAttributes = opts.privateAttributes ?? [];
    const testMode = opts.testMode === true;
    // Environment-derived egress default: ON in prod, OFF elsewhere. `env` (the
    // SDK's published-env selector) is the fallback signal when no native
    // NODE_ENV/SHIPEASY_ENV is set (e.g. on Cloudflare Workers).
    const prod = isProductionEnv(this.env);
    this.devOverridesOn = opts.devOverrides === true && (testMode || !prod);
    if (opts.devOverrides === true && !this.devOverridesOn) {
      logger.warn(
        "[shipeasy] devOverrides is ignored in a production process; the se_ov_dev cookie is never read",
      );
    }
    // Master network gate. testMode always forces offline; otherwise honour an
    // explicit isNetworkEnabled, else default to prod-on.
    this.networkEnabled = testMode ? false : (opts.isNetworkEnabled ?? prod);
    this.offline = !this.networkEnabled;
    // Self-monitoring: SDK-internal errors caught by safeRun report to
    // Shipeasy's own project. Off whenever the network is disabled and when
    // opted out.
    setInternalReportContext({
      side: "server",
      sdkVersion: version,
      enabled: this.networkEnabled && opts.disableInternalErrorReporting !== true,
    });
    this.telemetry = new Telemetry({
      endpoint: opts.telemetryUrl ?? DEFAULT_TELEMETRY_URL,
      sdkKey: this.apiKey,
      side: "server",
      env: this.env,
      // Off when the network is disabled; otherwise honour an explicit
      // disableTelemetry, else default to prod-on (off outside production).
      disabled: this.offline || (opts.disableTelemetry ?? !prod),
    });
    const modules = opts.modules ?? Engine.defaultModules;
    // Core entry + no `modules` list = an SDK that answers nothing. Say so once
    // (an explicit `modules: []` is deliberate and stays quiet).
    if (!opts.modules && modules.length === 0)
      logger.warn(
        "[shipeasy] no modules configured — pass configure({ modules: [...] }) with the modules " +
          "you import from @shipeasy/sdk/server/<module>, or import @shipeasy/sdk/server for all of them.",
      );
    for (const mod of modules) this.register(mod);
    if (opts.initialBlob || this.offline) this.initialized = true;
  }

  private register(mod: ServerModule): void {
    if (this.instances.has(mod.name)) return;
    for (const dep of mod.requires ?? []) this.register(dep);
    this.instances.set(mod.name, mod.create(this) as ServerModuleInstance);
  }

  /** The registered state of `mod`, or undefined when it isn't configured. */
  module<I extends object>(mod: ServerModule<I>): I | undefined {
    return this.instances.get(mod.name) as I | undefined;
  }

  /** @internal Look a module up by name (core never imports module code). */
  moduleByName<I extends object>(name: ServerModuleName): I | undefined {
    return this.instances.get(name) as I | undefined;
  }

  /** True when `name` is configured on this engine. */
  hasModule(name: ServerModuleName): boolean {
    return this.instances.has(name);
  }

  /**
   * Build a no-network, immediately-usable client for tests (Statsig-style).
   * init()/initOnce() are no-ops (never fetch), track() is a no-op, telemetry
   * is disabled, and the client is already "initialized" — seed every entity
   * with overrideFlag/overrideConfig/overrideExperiment. No SDK key required.
   */
  static forTesting(opts?: Partial<EngineOptions>): Engine {
    return new Engine({ apiKey: "", ...opts, testMode: true });
  }

  /**
   * Build a fully OFFLINE client from a pre-captured snapshot — no network ever.
   * Reuses the test-mode plumbing but seeds the REAL flags + experiments blobs
   * so evaluations run the canonical eval against the snapshot. Local overrides
   * still apply on top. Snapshot shape mirrors the wire bodies:
   * `{ flags: <GET /sdk/flags body>, experiments: <GET /sdk/experiments body> }`.
   */
  static fromSnapshot(
    snapshot: { flags: FlagsBlob; experiments: ExpsBlob },
    modules?: readonly ServerModule[],
  ): Engine {
    const engine = new Engine({ apiKey: "", testMode: true, modules });
    engine.flagsBlob = snapshot.flags;
    engine.expsBlob = snapshot.experiments;
    engine.initialized = true;
    return engine;
  }

  /**
   * Build a fully OFFLINE client from a snapshot JSON file on disk (Node only).
   * The file must contain `{ "flags": …, "experiments": … }`. See
   * {@link Engine.fromSnapshot}.
   */
  static fromFile(path: string, modules?: readonly ServerModule[]): Engine {
    // require() so the Node-only fs dependency never ends up in a browser bundle
    // of the server entry (this static is documented as Node/server-only).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    const raw = fs.readFileSync(path, "utf8");
    const snapshot = JSON.parse(raw) as { flags: FlagsBlob; experiments: ExpsBlob };
    return Engine.fromSnapshot(snapshot, modules);
  }

  // The fetched blobs, held by the rules / experiments modules. Read-write so
  // snapshots (and tests) can seed them.
  get flagsBlob(): FlagsBlob | null {
    return this.moduleByName<RulesState>("rules")?.blob ?? null;
  }
  set flagsBlob(blob: FlagsBlob | null) {
    const rules = this.moduleByName<RulesState>("rules");
    if (rules) rules.blob = blob;
  }
  get expsBlob(): ExpsBlob | null {
    return this.moduleByName<ExperimentsState>("experiments")?.blob ?? null;
  }
  set expsBlob(blob: ExpsBlob | null) {
    const exps = this.moduleByName<ExperimentsState>("experiments");
    if (exps) exps.blob = blob;
  }

  async init(): Promise<void> {
    if (this.offline) {
      this.initialized = true;
      return;
    }
    await this.fetchAll();
    this.initialized = true;
    this.startPoll();
  }

  async initOnce(): Promise<void> {
    if (this.offline || this.initialized) return;
    // Concurrent first requests on a fresh process share ONE fetch instead of
    // each starting their own. Cleared when it settles, so a failed or
    // timed-out first fetch is retried by the next caller rather than cached.
    this.initOncePending ??= this.fetchAll()
      .then(() => {
        this.initialized = true;
      })
      .finally(() => {
        this.initOncePending = null;
      });
    return this.initOncePending;
  }

  destroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const inst of this.instances.values()) inst.destroy?.();
  }

  /**
   * Subscribe to data-change notifications. The listener fires after a
   * background poll fetch returns NEW data (200, not 304). Never fires in
   * testMode/offline (no polling). Returns an unsubscribe function.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const l of this.changeListeners) {
      try {
        l();
      } catch (err) {
        logger.warn("[shipeasy] onChange listener threw:", String(err));
      }
    }
  }

  private startPoll(): void {
    this.timer = setInterval(() => {
      this.fetchAll(true).catch((err) =>
        logger.warn("[shipeasy] background poll failed:", String(err)),
      );
    }, this.pollInterval * 1000);
  }

  /** @internal A module reports the server's `X-Poll-Interval`; applied after the fetch round. */
  notePollInterval(seconds: number): void {
    this.pendingPollInterval = seconds;
  }

  private async fetchAll(fromPoll = false): Promise<void> {
    const sources = [...this.instances.values()].filter((i) => i.refresh);
    const changed = await Promise.all(sources.map((i) => i.refresh!(fromPoll)));
    const interval = this.pendingPollInterval;
    this.pendingPollInterval = null;
    if (interval !== null && interval !== this.pollInterval) {
      this.pollInterval = interval;
      if (this.timer !== null) {
        clearInterval(this.timer);
        this.startPoll();
      }
    }
    // Only fire on a background poll that brought NEW data (200, not 304) — the
    // initial init() fetch isn't a "change", and 304s leave the blob untouched.
    if (fromPoll && changed.some(Boolean)) this.notifyChange();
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
   * The shared `/collect` transport every module sends through. Fire-and-forget;
   * a no-op when the network is disabled. `what` names the sender in the
   * failure log.
   */
  sendEvents(events: unknown[], what: string): void {
    if (this.offline) return;
    globalThis
      .fetch(`${this.baseUrl}/collect`, {
        method: "POST",
        headers: { "X-SDK-Key": this.apiKey, "Content-Type": "text/plain" },
        body: JSON.stringify({ events }),
      })
      .catch((err) => logger.warn(`[shipeasy] ${what} failed:`, String(err)));
  }

  // ---- Delegating reads (back-compat surface; prefer `new Client(user)`) ----

  private flags(api: string): FlagsState | undefined {
    const s = this.moduleByName<FlagsState>("flags");
    if (!s) warnMissingModule("flags", api);
    return s;
  }

  private experiments(api: string): ExperimentsState | undefined {
    const s = this.moduleByName<ExperimentsState>("experiments");
    if (!s) warnMissingModule("experiments", api);
    return s;
  }

  /** Force `getFlag(name, …)` to return `value`, ignoring the fetched gate. */
  overrideFlag(name: string, value: boolean): void {
    this.flags("overrideFlag")?.flagOverrides.set(name, value);
  }

  /** Force `getConfig(name)` to return `value`, ignoring the fetched config. */
  overrideConfig(name: string, value: unknown): void {
    this.flags("overrideConfig")?.configOverrides.set(name, value);
  }

  /** Force `universe(...).assign()` onto `group` of experiment `name`. */
  overrideExperiment(name: string, group: string, params: Record<string, unknown>): void {
    this.experiments("overrideExperiment")?.overrides.set(name, { group, params });
  }

  /** Remove every programmatic override set via the override* methods. */
  clearOverrides(): void {
    this.moduleByName<FlagsState>("flags")?.clearOverrides();
    this.moduleByName<ExperimentsState>("experiments")?.clearOverrides();
  }

  getFlagDetail(name: string, user: User): FlagDetail {
    return this.flags("getFlagDetail")?.getFlagDetail(name, user) ?? {
      value: false,
      reason: "CLIENT_NOT_READY",
    };
  }

  getFlag(name: string, user: User, defaultValue = false): boolean {
    return this.flags("getFlag")?.getFlag(name, user, defaultValue) ?? defaultValue;
  }

  getConfig<T = unknown>(name: string, decode?: (raw: unknown) => T): T | undefined;
  getConfig<T = unknown>(name: string, opts: GetConfigOptions<T>): T;
  getConfig<T = unknown>(
    name: string,
    decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>,
  ): T | undefined {
    const s = this.flags("getConfig");
    if (s) return s.getConfig(name, decodeOrOpts);
    const opts = typeof decodeOrOpts === "object" ? decodeOrOpts : undefined;
    return opts && "defaultValue" in opts ? opts.defaultValue : undefined;
  }

  getKillswitch(name: string, switchKey?: string): boolean {
    return this.flags("getKillswitch")?.getKillswitch(name, switchKey) ?? false;
  }

  /**
   * Assign `user` within `universeName` (≤1 experiment per universe). Returns
   * the universe defaults when not enrolled; never throws.
   */
  assignUniverse(universeName: string, user: User): Assignment {
    return (
      this.experiments("universe().assign")?.assignUniverse(universeName, user) ??
      new AssignmentImpl(null, null, {})
    );
  }

  /** `engine.universe("checkout").assign(user)` — see {@link assignUniverse}. */
  universe<P = Record<string, unknown>>(name: string): { assign(user: User): Assignment<P> } {
    return { assign: (user: User) => this.assignUniverse(name, user) as Assignment<P> };
  }

  track(userId: string, eventName: string, props?: Record<string, unknown>): void {
    const s = this.moduleByName<EventsState>("events");
    if (!s) return warnMissingModule("events", "track");
    s.track(userId, eventName, props);
  }

  /** Report a structured error (the errors module). Fire-and-forget. */
  reportError(problem: unknown, consequence: Consequence, extras?: SeeExtras, kind?: SeeKind): void {
    const s = this.moduleByName<ErrorsState>("errors");
    if (!s) return warnMissingModule("errors", "see");
    s.reportError(problem, consequence, extras, kind);
  }

  /**
   * Verify a signed DevTools override cookie (`se_ov`) against the flags blob's
   * VERIFY key. Null without the flags or experiments module.
   */
  async verifyOverrides(cookieInput: string | null | undefined): Promise<OverrideMap | null> {
    const rules = this.moduleByName<RulesState>("rules");
    return rules ? rules.verifyOverrides(cookieInput) : null;
  }

  /** True when the dev-only `se_ov_dev` cookie may be read (opt-in + non-prod). */
  get devOverridesActive(): boolean {
    return this.devOverridesOn;
  }

  /**
   * Evaluate all flags, configs, kill switches and experiments for a user
   * against the locally cached blobs (no network call), applying `?se_*` URL
   * overrides and a verified override cookie. Each configured module fills its
   * own part; the rest stays empty. Intended for SSR bootstrap.
   */
  evaluate(user: User, rawUrl?: string, verified?: OverrideMap | null): BootstrapPayload {
    const out = emptyBootstrap();
    this.moduleByName<FlagsState>("flags")?.contribute(out, user, rawUrl, verified);
    this.moduleByName<ExperimentsState>("experiments")?.contribute(out, user, rawUrl, verified);
    return out;
  }
}

// Registry-global so the same resolver is visible no matter how many copies of
// the SDK module a bundler produces (same rationale as the i18n/edit-mode
// symbols below). Registered once — typically from Next `instrumentation.ts` —
// and invoked per request inside shipeasy().
const _IDENTITY_RESOLVER_SYM = Symbol.for("@shipeasy/sdk:server-identity-resolver");

/**
 * Register the authoritative, request-scoped identity resolver ONCE, outside
 * your render path (Next `instrumentation.ts` `register()`, a server bootstrap
 * module, …). The SDK calls it on every `shipeasy()` and evaluates both the nav
 * reads and the bootstrap tag against the result, so client and server agree on
 * the same user with no anon→identified flip. Inside the resolver, read your own
 * session (it runs within the request, so `await auth()` / `cookies()` work).
 *
 * Precedence: an explicit `user`/`identify` passed to `shipeasy()` wins over
 * this; this wins over the signed `__se_id` cookie; that wins over `__se_anon_id`.
 * Pass `null` to clear a previously-registered resolver.
 *
 * ```ts
 * // instrumentation.ts
 * import { setServerIdentity } from "@shipeasy/sdk/server";
 * export async function register() {
 *   setServerIdentity(async () => {
 *     const s = await auth();
 *     return s?.user?.email ? { user_id: s.user.email, email: s.user.email } : null;
 *   });
 * }
 * ```
 */
export function setServerIdentity(resolver: IdentityResolver | null): void {
  (globalThis as Record<symbol, unknown>)[_IDENTITY_RESOLVER_SYM] = resolver ?? undefined;
}

function getRegisteredIdentityResolver(): IdentityResolver | undefined {
  return (globalThis as Record<symbol, unknown>)[_IDENTITY_RESOLVER_SYM] as
    | IdentityResolver
    | undefined;
}

/** Run an identity resolver, swallowing any failure to a null (stay anonymous). */
async function resolveIdentity(resolver: IdentityResolver | undefined): Promise<User | null> {
  if (!resolver) return null;
  try {
    return (await resolver()) ?? null;
  } catch {
    // A resolver that throws (session store down, no request context) must never
    // break the render — fall through to anonymous, exactly like a cookie miss.
    return null;
  }
}

// Cross-SDK identity contract: the stable anonymous bucketing unit lives in a
// first-party, JS-readable `__se_anon_id` cookie. Every SDK (TS server/client,
// Ruby, React, future ones) reads this cookie as the default unit so buckets
// agree across the whole stack. Name + format are frozen — see
// experiment-platform/18-identity-bucketing.md.
export const ANON_ID_COOKIE = "__se_anon_id";

// The cookie value is client-controllable, and we both bucket on it and inline
// it into a bootstrap <script>. Constrain it to an opaque token charset so a
// tampered cookie can never break out of the script or poison bucketing — a
// value that fails this is treated as absent (we mint a fresh one instead).
const ANON_ID_RX = /^[A-Za-z0-9_-]{1,64}$/;

function mintAnonId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `anon_${Math.random().toString(36).slice(2)}`;
}

// The process-wide engine. Module-scoped: the build code-splits every server
// entry point (`/server`, `/server/core`, `/server/flags`, …) over one shared
// core chunk, so they all see this same slot.
let _server: Engine | null = null;
function getGlobalEngine(): Engine | null {
  return _server;
}
function setGlobalEngine(engine: Engine | null): void {
  _server = engine;
}

export function configureShipeasyServer(opts: EngineOptions): Engine {
  const existing = getGlobalEngine();
  if (existing) return existing;
  const engine = new Engine(opts);
  setGlobalEngine(engine);
  return engine;
}

export function getShipeasyServerClient(): Engine | null {
  return getGlobalEngine();
}

export function _resetShipeasyServerForTests(): void {
  getGlobalEngine()?.destroy();
  setGlobalEngine(null);
}

// ---- Unified top-level configure API ----

/**
 * Where `shipeasy()` reads this request's cookies from. Next.js supplies them
 * ambiently via `next/headers`; every other server has to hand them over, so
 * this accepts whatever your framework already has:
 *
 *   • a raw `Cookie:` header string — `req.headers.cookie` (Express/Nest/Fastify),
 *     `c.req.header("cookie")` (Hono), `event.node.req.headers.cookie` (Nitro)
 *   • a WHATWG `Request` — cookies AND the query string are read from it, so
 *     `?se_ks_*` / `?se_exp_*` URL overrides work without middleware
 *   • a Next-style accessor — `{ get(name): { value } | undefined }`
 */
export type ServerCookieSource =
  | string
  | Request
  | { get(name: string): { value: string } | undefined };

/** The slice of `next/headers` the ambient fallback below uses. Both members are
 *  optional — a runtime that resolves the module but not these (or a future Next
 *  that renames them) must degrade to "no cookie", never throw. */
type NextHeadersModule = {
  headers?: () => Promise<Headers> | Headers;
  cookies?: () =>
    | Promise<{ get: (n: string) => { value: string } | undefined }>
    | { get: (n: string) => { value: string } | undefined };
};

/** Soft-load Next.js's ambient `next/headers`. Returns null in every runtime that
 *  does not have it — Cloudflare Workers, Express, Hono, plain Node — where the
 *  caller passes `opts.cookies` instead.
 *
 *  Next is NOT a dependency and NOT a peer of this package, and two separate
 *  things have to hold for that to stay true:
 *
 *  1. **Runtime** — a missing module must not escape `shipeasy()`. That is the
 *     `catch`.
 *  2. **Build time** — a bare `import("next/headers")` string literal is
 *     statically analysable, so Rollup/Vite resolve it while bundling a non-Next
 *     app and hard-fail ("Rollup failed to resolve import 'next/headers'") long
 *     before any `catch` can run.
 *
 *  Hence the odd-looking concatenation, which is load-bearing and split back
 *  apart in the published bundle by the `unfold-next-headers` tsup plugin (esbuild
 *  constant-folds it here): webpack and Turbopack EVALUATE it, so a Next app still
 *  binds to Next's own bundled `next/headers` and the request-scoped cookie read
 *  keeps working, while Rollup and Vite decline to analyse it and leave a
 *  runtime-only import that just lands in the catch off Next.
 *
 *  What NOT to do: a `webpackIgnore`/`turbopackIgnore` comment also silences the
 *  build error, but it makes Next load a SECOND, unbundled copy outside the
 *  request scope — the ambient read then fails at runtime and every request mints
 *  a fresh anonymous id. Same for hiding the specifier in a plain variable:
 *  Turbopack folds it, webpack does not, so webpack Next apps break silently. */
async function loadNextHeaders(): Promise<NextHeadersModule | null> {
  try {
    return (await import("next" + "/headers")) as NextHeadersModule;
  } catch {
    return null;
  }
}

/** Normalise any {@link ServerCookieSource} to a plain name → value reader.
 *  Returns null when there is nothing usable to read from. */
function cookieReader(src: ServerCookieSource | undefined): ((n: string) => string | undefined) | null {
  if (!src) return null;
  if (typeof src === "string") return (n) => parseCookieHeader(src)[n];
  if (typeof (src as { get?: unknown }).get === "function" && !(src instanceof Request)) {
    const accessor = src as { get(name: string): { value: string } | undefined };
    return (n) => {
      try {
        return accessor.get(n)?.value;
      } catch {
        return undefined;
      }
    };
  }
  if (src instanceof Request) {
    const header = src.headers.get("cookie") ?? "";
    return (n) => parseCookieHeader(header)[n];
  }
  return null;
}

/** Warn once per process when `shipeasy()` had to mint an anonymous id with no
 *  way to read cookies at all. That is a misconfiguration, not a new visitor:
 *  every request re-mints, so logged-out visitors get re-bucketed on each render
 *  and their rollout / experiment assignment is never stable. Silenced in local
 *  dev + test (expected noise there, same as the missing-key warning) so it only
 *  surfaces on real deploys, where it corrupts experiment data silently. */
let warnedNoCookieSource = false;
function warnNoCookieSource(): void {
  if (warnedNoCookieSource || isDevOrTestEnv()) return;
  warnedNoCookieSource = true;
  logger.warn(
    "[shipeasy] shipeasy() minted a fresh anonymous id because it could not read " +
      "any cookies. Anonymous bucketing will NOT be stable across requests — pass " +
      "the request's cookies, e.g. shipeasy({ cookies: req.headers.cookie }). " +
      "(Next.js reads them automatically; every other server must pass them.)",
  );
}

/** Minimal `Cookie:` header parser — first occurrence of a name wins, values
 *  are percent-decoded when decodable (a malformed escape is passed through). */
function parseCookieHeader(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in out) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export interface ShipeasyServerConfig {
  /**
   * The modules to run (see {@link EngineOptions.modules}). Omitted: all of
   * them from `@shipeasy/sdk/server`, none from `@shipeasy/sdk/server/core`.
   */
  modules?: readonly ServerModule[];
  /**
   * Server key — the ONLY key the server entrypoint accepts. Authenticates
   * flag/experiment fetches (requireKey("server")) AND SSR i18n string fetches
   * (the /sdk/i18n/strings route accepts the server key for server-side use).
   * Never embedded in browser output. The browser uses its own client key via
   * `shipeasy({ clientKey })` from `@shipeasy/sdk/client` — the server never
   * sees or forwards the client key. If omitted, flag/experiment/i18n loading
   * is skipped and a warning is logged (suppressed in local dev / test).
   */
  serverKey?: string;
  /** Raw URL or query string for applying ?se_ks_* / ?se_cf_* / ?se_exp_* overrides. */
  urlOverrides?: string;
  /**
   * This request's cookies. **Required on non-Next servers** for anonymous
   * bucketing to be stable: the `__se_anon_id` cookie is how a logged-out
   * visitor keeps the same rollout / experiment assignment across requests, and
   * without a source to read it from every render mints a fresh id and
   * re-buckets. Next.js reads it ambiently from `next/headers`; Express, Nest,
   * Fastify, Hono, Nitro and friends pass it here — see
   * {@link ServerCookieSource} for the accepted shapes.
   *
   * Also unlocks the signed `se_ov` override cookie and (when you pass a
   * `Request`) `?se_*` URL overrides on servers with no middleware.
   */
  cookies?: ServerCookieSource;
  /**
   * Signed DevTools override cookie (`se_ov`) for server-trusted overrides of all
   * kinds (flags/kill switches/configs/experiments). Pass the bare cookie value
   * OR a full `Cookie:` header string — the SDK parses `se_ov` out and verifies
   * its signature against this project's key before applying. Framework-general:
   * read the cookie however your framework exposes it (`next/headers`,
   * `req.headers.cookie`, `c.req.header('cookie')`, Rack `request.cookies`, …).
   * On Next.js it's auto-read from `cookies()` when omitted. Unverifiable/absent
   * ⇒ ignored (real values resolve).
   */
  overrideCookie?: string;
  /**
   * User attributes for flag and experiment evaluation. Highest-precedence
   * identity source — an explicit `user` here overrides both the registered
   * {@link setServerIdentity} resolver and the signed `__se_id` cookie.
   */
  user?: User;
  /**
   * Request-scoped identity resolver — the authoritative "who is this user"
   * source. Called once per `shipeasy()` (i.e. per request); read your own
   * session inside it (`await auth()`, a JWT cookie, a header). Its result is
   * layered UNDER an explicit `user` and OVER the signed `__se_id` cookie, then
   * used to evaluate BOTH the nav reads and the bootstrap tag — so the emitted
   * `data-flags` already carry the identified user's values and the browser SDK
   * seeds with no anon→identified flip.
   *
   * Prefer registering it ONCE via {@link setServerIdentity} (e.g. Next
   * `instrumentation.ts`) so the identity plumbing lives outside your render
   * path; this per-call option wins over the registered one when both are set.
   * Returning `null`/`undefined` (or throwing — errors are swallowed) leaves the
   * request anonymous. See experiment-platform/18-identity-bucketing.md.
   */
  identify?: IdentityResolver;
  /** i18n profile to load for SSR translations, e.g. "en:prod". Defaults to "en:prod". */
  i18nDefaultProfile?: string;
  /** i18n behaviour toggles (shared process-wide with the browser `i18n.t()`). */
  i18n?: {
    /**
     * Render each i18n key verbatim instead of resolving its translated value,
     * so tests/snapshots assert against stable data. Defaults to `true` when the
     * runtime env is `"test"` (`SHIPEASY_ENV` / `NODE_ENV`), `false` otherwise.
     * Applies to `i18n.t()` calls in SSR'd "use client" components too.
     */
    renderKeysOnly?: boolean;
  };
  /**
   * How chatty the SDK is on `console` when it swallows an internal error.
   * `silent` < `error` < `warn` < `info` < `debug`; defaults to `"warn"`. Every
   * runtime read/track/see call fails silently to a safe default and reports the
   * cause at this level. See {@link EngineOptions.logLevel}.
   */
  logLevel?: LogLevel;
  /**
   * Master network switch — `false` puts the SDK fully offline (no fetch, no
   * track, no telemetry, no error self-monitoring). Defaults to
   * environment-derived: ON in production, OFF everywhere else. See
   * {@link EngineOptions.isNetworkEnabled}.
   */
  isNetworkEnabled?: boolean;
  /**
   * Disable per-evaluation usage telemetry ("tracking"). Defaults to
   * environment-derived: ON in production, OFF everywhere else. On Cloudflare
   * Workers each beacon is an outbound subrequest, so disable on hot SSR paths
   * that evaluate many flags per request. See {@link EngineOptions.disableTelemetry}.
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
   * Attribute names usable for targeting but never persisted in analytics
   * (LD/Statsig `privateAttributes`). Stripped from every outbound `track()`
   * payload. See {@link EngineOptions.privateAttributes}.
   */
  privateAttributes?: string[];
  /**
   * The PUBLIC client key (`sdk_client_…`) the emitted tags carry: the i18n
   * loader uses it to revalidate strings at runtime, and the devtools overlay
   * authenticates with it. NEVER the server key — this value ships to the
   * browser. Set it here once and `getBootstrapTags()` / `getDevtoolsTag()`
   * need no arguments.
   */
  clientKey?: string;
  /**
   * Your Shipeasy project id (`proj_…`), read by {@link ShipeasyServerHandle.getDevtoolsTag}.
   * The devtools overlay needs it to know which project it is wired to.
   */
  projectId?: string;
  /** CDN origin the emitted tags are built against. Defaults to https://cdn.shipeasy.ai. */
  cdnBaseUrl?: string;
}

export interface ShipeasyServerHandle {
  flags: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<string, ExperimentResult<Record<string, unknown>>>;
  /**
   * Structured `<script>` tag specs to drop into the document head: the
   * cross-platform SSR bootstrap tag (loads /sdk/runtime.js, which installs
   * window.shipeasy, republishes window.__SE_BOOTSTRAP and writes the anon
   * cookie) and, when there are SSR strings or a client key,
   * the i18n loader tag. Use this in React: scripts inserted via
   * `dangerouslySetInnerHTML` do NOT execute, so render real `<script>`
   * elements from these specs (see apps/ui root layout).
   */
  getBootstrapData(emit?: BootstrapEmitOptions): BootstrapData;
  /**
   * The same tags rendered as an HTML string, for non-React SSR (Express, raw
   * templates) where the markup is emitted directly into the served HTML (and
   * therefore executes normally). This is the canonical cross-platform shape
   * every server SDK mirrors.
   */
  getBootstrapTags(emit?: BootstrapEmitOptions): string;
  /**
   * The devtools overlay tag spec — the hosted `se-devtools.js` bundle, which
   * reads the project id and public client key off the tag and opens with
   * Shift+Alt+S or on any page loaded with `?se=1`. Every value defaults to the
   * `projectId` / `clientKey` / `cdnBaseUrl` passed to {@link shipeasy}, so this
   * takes no arguments. Render it for your own team only.
   */
  getDevtoolsData(emit?: DevtoolsEmitOptions): ScriptTagSpec;
  /** The devtools overlay tag rendered as an HTML string. See {@link getDevtoolsData}. */
  getDevtoolsTag(emit?: DevtoolsEmitOptions): string;
}

/**
 * Initialise the ShipEasy server SDK, evaluate flags for this request, and
 * return a handle. Call once per request in your root layout (or page for
 * URL-override support). Failure is non-fatal — evaluation returns empty
 * payloads and i18n falls back to hardcoded strings.
 */
export async function shipeasy(opts: ShipeasyServerConfig): Promise<ShipeasyServerHandle> {
  // The server entrypoint uses ONE key: the server key. It authenticates
  // /sdk/flags + /sdk/experiments (requireKey("server")) and SSR i18n
  // (/sdk/i18n/strings now accepts the server key for server-side use). The
  // client key never reaches the server — the browser configures itself with
  // its own client key via `shipeasy({ clientKey })` from @shipeasy/sdk/client.
  // If the server key is missing, skip every fetch and warn with an actionable
  // message rather than firing a doomed request. Stay quiet in local dev / test,
  // where running without a key is expected and the warning is just noise.
  const serverKey = opts.serverKey ?? "";
  if (!serverKey && !isDevOrTestEnv()) {
    logger.warn(
      "[shipeasy] No server key — flags, experiments and SSR i18n skipped. Pass " +
        "`serverKey` to shipeasy() from @shipeasy/sdk/server with your server key " +
        "(SHIPEASY_SERVER_KEY). Set it as a Worker secret with " +
        "`wrangler secret put SHIPEASY_SERVER_KEY` (or add it to .env for local dev). " +
        "Do not pass a client key here — the server entrypoint only accepts the server key.",
    );
  }
  const profile = opts.i18nDefaultProfile ?? "en:prod";
  const engine = configureShipeasyServer({
    apiKey: serverKey,
    isNetworkEnabled: opts.isNetworkEnabled,
    disableTelemetry: opts.disableTelemetry,
    disableInternalErrorReporting: opts.disableInternalErrorReporting,
    privateAttributes: opts.privateAttributes,
    logLevel: opts.logLevel,
    modules: opts.modules,
  });
  const i18nState = engine.moduleByName<I18nState>("i18n");
  // Resolve URL overrides: explicit opts.urlOverrides wins; otherwise try
  // (a) the x-se-search header (injected by middleware when one is wired up)
  // and (b) the `se_edit_labels` cookie that the inline patcher sets on the
  // browser the first time it sees `?se_edit_labels=1`. The cookie is what
  // makes SSR aware of edit-mode in deployments without middleware (apps
  // running on opennext-cloudflare don't yet have a Node-runtime proxy).
  // A caller-supplied cookie source (any non-Next server) is consulted first —
  // `next/headers` below is the Next-only ambient fallback.
  const readCookie = cookieReader(opts.cookies);

  let resolvedUrlOverrides = opts.urlOverrides;
  if (!resolvedUrlOverrides && readCookie) {
    // A full Request carries the query string, so `?se_ks_*` overrides work
    // without any middleware injecting x-se-search.
    if (opts.cookies instanceof Request) {
      const q = opts.cookies.url.split("?")[1];
      if (q && /(^|&)se[_-]/.test(q)) resolvedUrlOverrides = q;
    }
    if (!resolvedUrlOverrides && readCookie("se_edit_labels") === "1") {
      resolvedUrlOverrides = "se_edit_labels=1";
    }
  }
  if (!resolvedUrlOverrides) {
    try {
      // Next-only ambient fallback; null in every other runtime (see loadNextHeaders).
      const next = await loadNextHeaders();
      const h = next?.headers ? await Promise.resolve(next.headers()) : null;
      const search = h?.get("x-se-search") ?? "";
      if (search) {
        resolvedUrlOverrides = search;
      } else if (next?.cookies) {
        const c = await Promise.resolve(next.cookies());
        if (c.get?.("se_edit_labels")?.value === "1") {
          resolvedUrlOverrides = "se_edit_labels=1";
        }
      }
    } catch {}
  }
  // Resolve the signed override cookie (`se_ov`): explicit opts.overrideCookie
  // wins; otherwise soft-read it from Next's cookies() (falls back silently in
  // non-Next runtimes, where the app passes opts.overrideCookie explicitly).
  let resolvedOverrideCookie = opts.overrideCookie ?? readCookie?.("se_ov");
  if (!resolvedOverrideCookie) {
    try {
      const next = await loadNextHeaders();
      if (next?.cookies) {
        const c = await Promise.resolve(next.cookies());
        resolvedOverrideCookie = c.get?.("se_ov")?.value;
      }
    } catch {}
  }

  // Edit mode is set before i18n.init()'s idempotency check so the page's
  // ?se_edit_labels param always wins even when layout ran first.
  const editLabels = resolvedUrlOverrides
    ? new URLSearchParams(resolvedUrlOverrides).has("se_edit_labels")
    : false;
  await Promise.allSettled([
    serverKey ? engine.initOnce() : Promise.resolve(),
    i18nState?.prepareRequest({
      serverKey,
      profile,
      editLabels,
      renderKeysOnly: opts.i18n?.renderKeysOnly,
    }) ?? Promise.resolve(),
  ]);

  // Resolve the request's IDENTITY (who the user is) before bucketing. The
  // authoritative source is the app's own session, surfaced via an identity
  // resolver — a per-call `opts.identify` (wins) or the register-once
  // setServerIdentity() one. Its result is layered UNDER an explicit `opts.user`
  // (explicit always wins) so both the nav reads and the bootstrap tag evaluate
  // for the same identified user — no anon→identified flip on the client. A
  // resolver that returns null / throws leaves the request anonymous.
  // (Precedence source #3, the signed `__se_id` cookie, is layered in below.)
  const resolvedIdentity = await resolveIdentity(opts.identify ?? getRegisteredIdentityResolver());
  const identityUser: User | undefined =
    resolvedIdentity || opts.user
      ? { ...(resolvedIdentity ?? {}), ...(opts.user ?? {}) }
      : undefined;

  // Resolve the stable anonymous bucketing unit. Precedence:
  //   1. an explicit user_id (from the caller OR the identity resolver) — no anon needed
  //   2. an explicit anonymous_id
  //   3. the `__se_anon_id` cookie — minted by edge middleware on the first
  //      request (and forwarded to this render via the request headers), or
  //      persisted by a previous response's bootstrap script
  //   4. a freshly minted id — defensive fallback for the first request on a
  //      route middleware doesn't cover; the bootstrap script then persists it
  // This is the SAME value the browser SDK adopts (cookie / bootstrap), so SSR
  // and client bucket identically at any rollout %. The cookie name + format are
  // a cross-SDK contract — see experiment-platform/18-identity-bucketing.md.
  let anonId: string | undefined;
  if (!identityUser?.user_id) {
    if (identityUser?.anonymous_id) {
      // Explicit caller value — trusted, used verbatim.
      anonId = identityUser.anonymous_id as string;
    } else {
      // A caller-supplied cookie source first — this is the ONLY path that can
      // reach the cookie on a non-Next server, and without it every request
      // mints a fresh id and re-buckets anonymous visitors.
      const supplied = readCookie?.(ANON_ID_COOKIE);
      if (supplied && ANON_ID_RX.test(supplied)) anonId = supplied; // untrusted — validated
      // Did we have ANY way to read cookies this request? Distinguishes "the
      // visitor is genuinely new" from "this server can never see the cookie".
      let sawCookieSource = readCookie !== null;
      if (!anonId) {
        try {
          const next = await loadNextHeaders();
          if (next?.cookies) {
            const c = await Promise.resolve(next.cookies());
            sawCookieSource = true;
            const raw = c.get?.(ANON_ID_COOKIE)?.value;
            if (raw && ANON_ID_RX.test(raw)) anonId = raw; // untrusted cookie — validated
          }
        } catch {}
      }
      if (!anonId) {
        anonId = mintAnonId(); // no/invalid cookie → fresh id
        if (!sawCookieSource) warnNoCookieSource();
      }
    }
  }
  const effectiveUser: User = anonId
    ? { anonymous_id: anonId, ...identityUser }
    : { ...identityUser };

  // Verify the signed override cookie AFTER initOnce (the flags blob carries the
  // verify key). Async (Web Crypto); the verified map is applied synchronously
  // inside evaluate(). Null when absent/forged/expired ⇒ real values resolve.
  const verifiedOverrides =
    serverKey && resolvedOverrideCookie
      ? await safeRun("shipeasy.verifyOverrides", Promise.resolve(null), () =>
          engine.verifyOverrides(resolvedOverrideCookie),
        )
      : null;

  const bootstrap = safeRun("shipeasy.evaluate", emptyBootstrap(), () =>
    engine.evaluate(effectiveUser, resolvedUrlOverrides, verifiedOverrides),
  );
  // No i18n module ⇒ no labels and no i18n loader tag.
  const i18nData = i18nState?.forRequest() ?? null;

  // Everything the emitted tags need, resolved once from this request + the
  // config, so `getBootstrapTags()` / `getDevtoolsTag()` take no arguments. An
  // explicit `emit` field still wins per call.
  const tagDefaults: BootstrapEmitOptions = {
    i18nProfile: profile,
    anonId,
    identifiedUser: identityUser,
    clientKey: opts.clientKey,
    baseUrl: opts.cdnBaseUrl,
  };

  const bootstrapData = (emit?: BootstrapEmitOptions): BootstrapData => {
    const data = getBootstrapData(bootstrap, i18nData, { ...tagDefaults, ...emit });
    return i18nState ? data : { ...data, i18nLoader: null };
  };

  return {
    flags: bootstrap.flags,
    configs: bootstrap.configs,
    experiments: bootstrap.experiments,
    getBootstrapData(emit?: BootstrapEmitOptions) {
      return bootstrapData(emit);
    },
    getBootstrapTags(emit?: BootstrapEmitOptions) {
      return renderBootstrapData(bootstrapData(emit));
    },
    getDevtoolsData(emit?: DevtoolsEmitOptions) {
      return getDevtoolsData({
        projectId: opts.projectId,
        clientKey: opts.clientKey,
        baseUrl: opts.cdnBaseUrl,
        ...emit,
      });
    },
    getDevtoolsTag(emit?: DevtoolsEmitOptions) {
      return renderScriptTag(
        getDevtoolsData({
          projectId: opts.projectId,
          clientKey: opts.clientKey,
          baseUrl: opts.cdnBaseUrl,
          ...emit,
        }),
      );
    },
  };
}

// ---- Framework-agnostic bootstrap tag helpers ----
//
// The SSR payload now rides DECLARATIVE <script> tags carrying data-* attrs,
// not a server-generated inline JS blob. Two tags:
//   1. <script src=".../sdk/runtime.js" data-se-bootstrap data-se-boot
//      data-flags=… …> — the runtime reads its own attrs, installs
//      window.shipeasy, republishes window.__SE_BOOTSTRAP (NO key) and writes
//      the __se_anon_id cookie pre-paint. Both marker attributes ride the tag:
//      this SDK's browser entry finds it by data-se-bootstrap, the runtime
//      finds itself by data-se-boot.
//   2. <script src=".../sdk/i18n/loader.js" data-profile data-strings …>
//      — installs SSR strings for first paint (no flash, no fetch); with a
//      client key it also revalidates at runtime.
// Because the data is declarative, EVERY server SDK emits the same markup —
// this TS helper is just the reference implementation.
//
// The old inline edit-labels shim moved to the devtools bundle (it owns the
// whole label-editing loop); the old inline i18n shim is replaced by the
// loader's data-strings path.

export interface BootstrapEmitOptions {
  /** i18n profile recorded on both tags so the client loader matches SSR. Defaults to "en:prod". */
  i18nProfile?: string;
  /**
   * Stable anonymous bucketing id the server evaluated against. Emitted as
   * `data-anon-id`; the runtime exposes it on window.__SE_BOOTSTRAP and
   * persists it (pre-paint) to the first-party `__se_anon_id` cookie, so the
   * browser SDK buckets identically to SSR. Normally minted by edge
   * middleware; this is the fallback for routes it doesn't cover. See
   * experiment-platform/18-identity-bucketing.md.
   */
  anonId?: string;
  /**
   * Public client key. When provided, the i18n loader tag can revalidate
   * strings at runtime (`data-key`). Optional — the bootstrap tag NEVER carries
   * a key, and SSR first paint works keyless via `data-strings`.
   */
  clientKey?: string;
  /**
   * The identified user the server evaluated against (from the
   * {@link setServerIdentity} resolver / `shipeasy({ user })`). Emitted as
   * `data-user` so the browser SDK **adopts the server's identity** on first
   * paint — `bridge.user` shows it and a later client `identify()` reconciles
   * idempotently (no-op when it matches), instead of re-evaluating anonymously.
   * Auto-populated by the `shipeasy()` handle; pass explicitly only for custom
   * emission. Carries the caller's traits (PII) — omit / use id-only when the
   * page must not carry identity in markup. `anonymous_id`-only users emit nothing.
   */
  identifiedUser?: User;
  /** CDN base for the tag `src`s. Defaults to https://cdn.shipeasy.ai. */
  baseUrl?: string;
}

export interface DevtoolsEmitOptions {
  /**
   * Your Shipeasy project id (`proj_…`). Defaults to the `projectId` passed to
   * {@link shipeasy}. The overlay needs it to know which project it is wired to.
   */
  projectId?: string;
  /**
   * The PUBLIC client key the overlay authenticates with. Defaults to the
   * `clientKey` passed to {@link shipeasy}. NEVER the server key.
   */
  clientKey?: string;
  /** CDN base for the tag `src`. Defaults to https://cdn.shipeasy.ai. */
  baseUrl?: string;
  /**
   * Keep the `defer` attribute (default `true`). The overlay is a developer
   * tool — it is never needed for first paint, so it stays off the critical
   * rendering path unless you opt out.
   */
  defer?: boolean;
}

export interface ScriptTagSpec {
  src: string;
  /** Attribute name → value. An empty-string value renders as a bare boolean attribute (e.g. `data-se-bootstrap`). */
  attrs: Record<string, string>;
}

export interface BootstrapData {
  /** SSR bootstrap tag (loads /sdk/runtime.js) — always present. */
  bootstrap: ScriptTagSpec;
  /** i18n loader tag — null when there are no SSR strings and no client key. */
  i18nLoader: ScriptTagSpec | null;
}

const DEFAULT_CDN = "https://cdn.shipeasy.ai";

/**
 * Build the structured `<script>` tag specs for the SSR bootstrap. Render
 * these as REAL `<script>` elements (React: scripts set via innerHTML do not
 * execute). No SDK key is ever embedded in the bootstrap tag.
 */
export function getBootstrapData(
  bootstrap: BootstrapPayload | null,
  i18nData: I18nForRequest | null,
  opts: BootstrapEmitOptions,
): BootstrapData {
  const base = (opts.baseUrl ?? DEFAULT_CDN).replace(/\/$/, "");
  const profile = opts.i18nProfile ?? "en:prod";

  const attrs: Record<string, string> = {
    "data-se-bootstrap": "",
    "data-se-boot": "",
    "data-flags": JSON.stringify(bootstrap?.flags ?? {}),
    "data-configs": JSON.stringify(bootstrap?.configs ?? {}),
    "data-experiments": JSON.stringify(bootstrap?.experiments ?? {}),
    "data-killswitches": JSON.stringify(bootstrap?.killswitches ?? {}),
    "data-i18n-profile": profile,
    "data-api-url": base,
  };
  if (opts.anonId) attrs["data-anon-id"] = opts.anonId;
  // The server-identified user rides the tag so the browser SDK adopts the SAME
  // identity SSR evaluated against (no anon→identified flip). Only emit a real
  // identity — an anonymous_id-only user adds nothing beyond data-anon-id, and
  // emitting {} would just be noise.
  if (opts.identifiedUser) {
    const { anonymous_id: _anon, ...identity } = opts.identifiedUser;
    if (Object.keys(identity).length > 0) attrs["data-user"] = JSON.stringify(identity);
  }
  const bootstrapTag: ScriptTagSpec = { src: `${base}/sdk/runtime.js`, attrs };

  let i18nLoader: ScriptTagSpec | null = null;
  const hasStrings = !!(i18nData?.strings && Object.keys(i18nData.strings).length > 0);
  if (hasStrings || opts.clientKey) {
    const i18nAttrs: Record<string, string> = { "data-profile": profile };
    if (opts.clientKey) i18nAttrs["data-key"] = opts.clientKey;
    if (hasStrings) {
      i18nAttrs["data-strings"] = JSON.stringify(i18nData!.strings);
      i18nAttrs["data-locale"] = i18nData!.locale;
    }
    i18nLoader = { src: `${base}/sdk/i18n/loader.js`, attrs: i18nAttrs };
  }

  return { bootstrap: bootstrapTag, i18nLoader };
}

/**
 * Build the devtools overlay `<script>` tag spec. `se-devtools.js` is a hosted,
 * self-executing bundle — nothing to install, no overlay code in your bundle —
 * that reads the project and the PUBLIC client key off the tag. The overlay
 * opens with Shift+Alt+S or on any page loaded with `?se=1`.
 *
 * Every option is optional; the `shipeasy()` handle's `getDevtoolsData` /
 * `getDevtoolsTag` fill them in from the config. A tag with no project id still
 * renders — the overlay reports what it needs — so a missing value can never
 * break a render.
 */
export function getDevtoolsData(opts: DevtoolsEmitOptions = {}): ScriptTagSpec {
  const base = (opts.baseUrl ?? DEFAULT_CDN).replace(/\/$/, "");
  const attrs: Record<string, string> = {
    "data-project-id": opts.projectId ?? "",
    "data-client-api-key": opts.clientKey ?? "",
  };
  if (opts.defer !== false) attrs["defer"] = "";
  return { src: `${base}/se-devtools.js`, attrs };
}

/**
 * The devtools overlay tag as an HTML string, for non-React SSR. React callers
 * should render a real `<script>` element from {@link getDevtoolsData} instead
 * (scripts set via innerHTML do not execute).
 */
export function getDevtoolsTag(opts: DevtoolsEmitOptions = {}): string {
  return renderScriptTag(getDevtoolsData(opts));
}

/** Escape a value for safe inclusion in a double-quoted HTML attribute. */
function escapeAttr(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderScriptTag(spec: ScriptTagSpec): string {
  const attrs = Object.entries(spec.attrs)
    .map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`))
    .join("");
  return `<script src="${escapeAttr(spec.src)}"${attrs}></script>`;
}

/**
 * The bootstrap (and optional i18n loader) tags as an HTML string, for non-React
 * SSR (Express, raw templates) where the markup is emitted directly into the
 * served HTML and executes normally. React callers should use
 * {@link getBootstrapData} and render real `<script>` elements instead.
 */
export function getBootstrapTags(
  bootstrap: BootstrapPayload | null,
  i18nData: I18nForRequest | null,
  opts: BootstrapEmitOptions,
): string {
  return renderBootstrapData(getBootstrapData(bootstrap, i18nData, opts));
}

function renderBootstrapData(data: BootstrapData): string {
  const tags = [data.bootstrap];
  if (data.i18nLoader) tags.push(data.i18nLoader);
  return tags.map(renderScriptTag).join("");
}

/** Transform YOUR application's user object into Shipeasy targeting attributes. */
export type AttributesFn<U = unknown> = (user: U) => User;

const _identityAttributes: AttributesFn = (user) =>
  user && typeof user === "object" ? (user as User) : {};

let _attributes: AttributesFn = _identityAttributes;

export interface ConfigureOptions<U = unknown> extends Omit<EngineOptions, "apiKey"> {
  /** Server key — the single key the server side accepts (SHIPEASY_SERVER_KEY). */
  apiKey: string;
  /**
   * Map your own user object into the attribute bag every flag/experiment
   * evaluation sees. Runs once per `new Client(user)`. Omit when you already
   * pass a plain attribute object (identity transform — the object is used
   * verbatim, so it should carry `user_id`/`anonymous_id` + any targeting attrs).
   */
  attributes?: AttributesFn<U>;
  /**
   * Long-running server: start the **background poll** internally (initial fetch
   * + periodic refresh) so flags stay fresh without a redeploy. Default `false`.
   * With `poll: false` (default) a one-shot fetch is kicked off fire-and-forget
   * (serverless-friendly). You never need to call `engine.init()` yourself —
   * configuration owns the lifecycle.
   */
  poll?: boolean;
  /**
   * One-shot fetch on configure (fire-and-forget). Default `true`. Ignored when
   * `poll: true` (the poll does the initial fetch). Set `false` only if you want
   * to control the first fetch yourself.
   */
  init?: boolean;
}

/**
 * Configure the SDK once at app boot, then evaluate per user with
 * `new Client(user)`. Builds the process-wide {@link Engine} (polling + blob
 * cache + HTTP) and registers the `attributes` transform. The first call wins;
 * later calls return the existing engine (mirrors {@link configureShipeasyServer}).
 *
 * ```ts
 * import { configure, Client } from "@shipeasy/sdk/server";
 *
 * configure({
 *   apiKey: process.env.SHIPEASY_SERVER_KEY!,
 *   attributes: (u: MyUser) => ({ user_id: u.id, plan: u.plan, country: u.geo.country }),
 * });
 *
 * const flags = new Client(currentUser);
 * if (flags.getFlag("new_checkout")) { ... }
 * ```
 */
export function configure<U = unknown>(opts: ConfigureOptions<U>): Engine {
  const { attributes, poll = false, init = true, ...engineOpts } = opts;
  _attributes = (attributes as AttributesFn) ?? _identityAttributes;
  const engine = configureShipeasyServer(engineOpts);
  if (poll) {
    // Long-running server: initial fetch + periodic background refresh. The
    // poll lifecycle lives inside the engine — the docs never tell a user to
    // call engine.init() themselves.
    void engine.init().catch(() => {});
  } else if (init) {
    // Default: one-shot fire-and-forget fetch so the first
    // `new Client(user).getFlag(...)` resolves against real rules
    // (serverless-friendly). Mirrors the browser SDK's auto-fetch on configure.
    void engine.initOnce().catch(() => {});
  }
  return engine;
}

/** Test seam: reset the registered attribute transform. */
export function _resetConfigureForTests(): void {
  _attributes = _identityAttributes;
}

/**
 * Replace the process-wide engine + attribute transform. Unlike
 * {@link configure} (first-config-wins), the `configureFor*` siblings REPLACE so
 * a test suite can reconfigure between cases. Destroys any previous engine's
 * poll timer first.
 */
function _installGlobalEngine<U>(engine: Engine, attributes?: AttributesFn<U>): Engine {
  getGlobalEngine()?.destroy();
  setGlobalEngine(engine);
  _attributes = (attributes as AttributesFn) ?? _identityAttributes;
  return engine;
}

function _applyOverrides(
  engine: Engine,
  flags?: Record<string, boolean>,
  configs?: Record<string, unknown>,
  experiments?: Record<string, [string, Record<string, unknown>]>,
): void {
  for (const [name, value] of Object.entries(flags ?? {})) engine.overrideFlag(name, value);
  for (const [name, value] of Object.entries(configs ?? {})) engine.overrideConfig(name, value);
  for (const [name, [group, params]] of Object.entries(experiments ?? {}))
    engine.overrideExperiment(name, group, params);
}

/** Seed shapes shared by {@link configureForTesting} / {@link configureForOffline}. */
export interface ConfigureTestOptions<U = unknown> {
  /** Same transform as {@link configure} (default identity). */
  attributes?: AttributesFn<U>;
  /** Modules to run; defaults like {@link EngineOptions.modules}. */
  modules?: readonly ServerModule[];
  /** `{ name: bool }` — forced `getFlag` results. */
  flags?: Record<string, boolean>;
  /** `{ name: value }` — forced `getConfig` results. */
  configs?: Record<string, unknown>;
  /** `{ name: [group, params] }` — forced enrolments. */
  experiments?: Record<string, [string, Record<string, unknown>]>;
}

/**
 * Configure the SDK in **test mode** — a drop-in sibling of {@link configure}
 * with no network, ever (no api key needed). Seed what your code under test
 * should see, then read through the ordinary `new Client(user)`:
 *
 * ```ts
 * configureForTesting({ flags: { new_checkout: true } });
 * const flags = new Client({ user_id: "u_1" });
 * flags.getFlag("new_checkout"); // true
 * ```
 *
 * Replaces any previously-configured engine, so tests can reconfigure freely.
 */
export function configureForTesting<U = unknown>(opts: ConfigureTestOptions<U> = {}): Engine {
  const engine = Engine.forTesting({ modules: opts.modules });
  _applyOverrides(engine, opts.flags, opts.configs, opts.experiments);
  return _installGlobalEngine(engine, opts.attributes);
}

/** Options for {@link configureForOffline} — exactly one of `snapshot` / `path`. */
export interface ConfigureOfflineOptions<U = unknown> extends ConfigureTestOptions<U> {
  /** In-memory `{ flags: <body of /sdk/flags>, experiments: <body of /sdk/experiments> }`. */
  snapshot?: { flags: FlagsBlob; experiments: ExpsBlob };
  /** Path to a JSON file `{ flags, experiments }`. */
  path?: string;
}

/**
 * Configure the SDK **offline** — evaluate the REAL rules from an in-memory
 * snapshot or a JSON file, with no network. A drop-in sibling of
 * {@link configure} (no api key needed). Optional `flags`/`configs`/`experiments`
 * overrides are layered on top (same shapes as {@link configureForTesting}).
 * Replaces any previously-configured engine.
 */
export function configureForOffline<U = unknown>(opts: ConfigureOfflineOptions<U>): Engine {
  let engine: Engine;
  if (opts.path !== undefined) {
    engine = Engine.fromFile(opts.path, opts.modules);
  } else if (opts.snapshot !== undefined) {
    engine = Engine.fromSnapshot(opts.snapshot, opts.modules);
  } else {
    throw new Error("[shipeasy] configureForOffline requires either { snapshot } or { path }");
  }
  _applyOverrides(engine, opts.flags, opts.configs, opts.experiments);
  return _installGlobalEngine(engine, opts.attributes);
}

function _requireGlobal(fn: string): Engine {
  const engine = getShipeasyServerClient();
  if (!engine) {
    throw new Error(
      `[shipeasy] ${fn}(...) called before configure({ apiKey }) (or a configureFor* sibling).`,
    );
  }
  return engine;
}

/**
 * Drop every on-the-spot flag/config/experiment override — INCLUDING the seed
 * from {@link configureForTesting} (test mode has no blob beneath, so everything
 * reverts to the empty-blob defaults). Under {@link configureForOffline} the
 * snapshot remains and evaluations revert to it.
 */
export function clearOverrides(): void {
  _requireGlobal("clearOverrides").clearOverrides();
}

/**
 * Register a listener fired after a background poll fetches NEW data (a 200, not
 * a 304). Returns an unsubscribe callable. Requires `configure({ poll: true })`
 * (no poll thread runs otherwise). Configuration owns the engine; you never
 * touch it.
 */
export function onChange(listener: () => void): () => void {
  return _requireGlobal("onChange").onChange(listener);
}

/**
 * A user-bound evaluation handle. Construct one per user/request — it's cheap
 * (it delegates to the {@link Engine} built by {@link configure}); it does NOT
 * open its own connection or poll. The configured `attributes` transform runs
 * once here, so every getFlag/getConfig/getExperiment reads the same bag.
 *
 * ```ts
 * const flags = new Client(req.user);
 * flags.getFlag("new_checkout");                  // no user arg — bound at construction
 * flags.getExperiment("price_test", { price: 9 });
 * ```
 */
export class Client<U = unknown> {
  private readonly engine: Engine;
  /** The resolved attribute bag this handle evaluates against. */
  readonly attributes: User;

  constructor(user: U) {
    const engine = getShipeasyServerClient();
    if (!engine) {
      throw new Error(
        "[shipeasy] new Client(user) called before configure({ apiKey }). " +
          "Call configure() once at app boot from @shipeasy/sdk/server.",
      );
    }
    this.engine = engine;
    this.attributes = _attributes(user);
  }

  getFlag(name: string, defaultValue = false): boolean {
    return safeRun("Client.getFlag", defaultValue, () =>
      this.engine.getFlag(name, this.attributes, defaultValue),
    );
  }

  getFlagDetail(name: string): FlagDetail {
    return safeRun<FlagDetail>("Client.getFlagDetail", { value: false, reason: "CLIENT_NOT_READY" }, () =>
      this.engine.getFlagDetail(name, this.attributes),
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
   * Assign the bound user within a universe: `client.universe("checkout").assign()`.
   * The user is already bound at construction, so `assign()` takes no arg. Returns
   * an {@link Assignment} (`.group` / `.get(field, fallback)`) and auto-logs one
   * exposure when enrolled. Replaces the removed `getExperiment`.
   *
   * Pass the universe's param shape to type `.get()`:
   * `client.universe<{ primary_label: string }>("hero_cta")`.
   */
  universe<P = Record<string, unknown>>(name: string): { assign(): Assignment<P> } {
    return {
      assign: (): Assignment<P> =>
        safeRun<Assignment<P>>(
          "Client.universe.assign",
          new AssignmentImpl(null, null, {}) as Assignment<P>,
          () => this.engine.assignUniverse(name, this.attributes) as Assignment<P>,
        ),
    };
  }

  /** Read a killswitch (not user-bound; mirrors {@link Engine.getKillswitch}). */
  getKillswitch(name: string, switchKey?: string): boolean {
    return safeRun("Client.getKillswitch", false, () => this.engine.getKillswitch(name, switchKey));
  }

  /**
   * Record a conversion/metric event for the bound user. Derives the unit from
   * the resolved attribute bag (`user_id`, else `anonymous_id`) and delegates to
   * {@link Engine.track} — so an experiment is end-to-end Client-only (no need to
   * drop down to the Engine to log a conversion). Fire-and-forget; no-op in test
   * mode.
   */
  track(eventName: string, props?: Record<string, unknown>): void {
    safeRun("Client.track", undefined, () => {
      const id = this.attributes.user_id ?? this.attributes.anonymous_id;
      if (id === undefined) return;
      this.engine.track(String(id), eventName, props);
    });
  }
}
