// Shipeasy server SDK — the all-in-one entry (`@shipeasy/sdk/server`).
//
// Loads core plus EVERY module and makes them the default, so
// `configure({ apiKey })` / `shipeasy({ serverKey })` behave exactly as before
// modules existed. To load only what you use, import from the per-module
// entries instead: `@shipeasy/sdk/server/core` + `/server/flags`,
// `/server/experiments`, `/server/events`, `/server/errors`, `/server/i18n`.

import { safeRun } from "../logger";
import type { OverrideMap } from "../overrides/cookie";
import { AssignmentImpl } from "./assignment";
import { Engine, configureShipeasyServer, getShipeasyServerClient } from "./core";
import { errorsModule } from "./errors";
import { eventsModule } from "./events";
import { experimentsModule } from "./experiments";
import { flagsModule } from "./flags";
import { i18nModule } from "./i18n";
import type { Assignment, BootstrapPayload, EngineOptions, FlagDetail, GetConfigOptions, User } from "./types";

/** Every server module, in registration order. The barrel's default. */
export const allServerModules = [flagsModule, experimentsModule, eventsModule, errorsModule, i18nModule] as const;
Engine.defaultModules = allServerModules;

export * from "./entry-core";
export { flagsModule, overrideFlag, overrideConfig, FlagsState } from "./flags";
export {
  withRequestOverrides,
  decodeDevOverrideCookie,
  OVERRIDES_HEADER_NAME,
  DEV_OVERRIDE_COOKIE_NAME,
} from "./rules";
export {
  experimentsModule,
  overrideExperiment,
  createInMemoryStickyStore,
  ExperimentsState,
} from "./experiments";
export { eventsModule, EventsState } from "./events";
export {
  errorsModule,
  ErrorsState,
  see,
  seeContext,
  seeExtrasContext,
  addExtras,
  clearExtras,
  runWithExtras,
  isExpected,
} from "./errors";
export type {
  SeeApi,
  Consequence,
  SeeChain,
  SeeControlFlowChain,
  SeeErrorEvent,
  SeeExtras,
  SeeKind,
  SeeViolationChain,
  Violation,
} from "./errors";
export { i18nModule, I18nState, i18n, fetchLabelsForSSR } from "./i18n";
export type { I18nForRequest, LabelFile, FetchLabelsOptions } from "./i18n";
export { _murmur3ForTests } from "./murmur";

// ---- Legacy `flags` facade ----
//
// The pre-`Client` singleton API: configure once, then call `flags.*` from any
// module without passing the Engine around. Methods return safe defaults when
// the singleton hasn't been configured (or after destroy()).
export const flags = {
  configure(opts: EngineOptions): void {
    configureShipeasyServer(opts);
  },
  /**
   * Long-running server: starts the background poll. Call once at app boot.
   * Throws if the initial fetch fails (caller decides whether to crash or degrade).
   */
  init(): Promise<void> {
    const _server = getShipeasyServerClient();
    if (!_server) throw new Error("[shipeasy] flags.init called before configure()");
    return _server.init();
  },
  /** Serverless / edge: fetch rules once, no background timer. */
  initOnce(): Promise<void> {
    const _server = getShipeasyServerClient();
    if (!_server) throw new Error("[shipeasy] flags.initOnce called before configure()");
    return _server.initOnce();
  },
  /** Stop background timers. Safe to call repeatedly. */
  destroy(): void {
    getShipeasyServerClient()?.destroy();
  },
  get(name: string, user: User, defaultValue = false): boolean {
    return safeRun("flags.get", defaultValue, () => getShipeasyServerClient()?.getFlag(name, user, defaultValue) ?? defaultValue);
  },
  /** Evaluate a gate and report why (value + reason). See {@link FlagDetail}. */
  getDetail(name: string, user: User): FlagDetail {
    return safeRun<FlagDetail>("flags.getDetail", { value: false, reason: "CLIENT_NOT_READY" }, () =>
      getShipeasyServerClient()?.getFlagDetail(name, user) ?? { value: false, reason: "CLIENT_NOT_READY" },
    );
  },
  getConfig<T = unknown>(
    name: string,
    decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>,
  ): T | undefined {
    // Forward the legacy decode callback OR the options object unchanged.
    return safeRun<T | undefined>("flags.getConfig", undefined, () =>
      getShipeasyServerClient()?.getConfig(name, decodeOrOpts as GetConfigOptions<T>),
    );
  },
  /**
   * Assign `user` within a universe: `flags.universe("checkout").assign(user)`.
   * A universe is a mutual-exclusion pool, so the unit lands in ≤1 experiment;
   * the returned {@link Assignment} exposes `.group` / `.get(field, fallback)`
   * and auto-logs one exposure when enrolled. Before configure() (or on any
   * error) it returns a safe not-enrolled handle. This replaces the removed
   * `getExperiment` — read experiments by universe, never by name.
   *
   * Pass the universe's param shape to type `.get()`:
   * `flags.universe<{ primary_label: string }>("hero_cta")`.
   */
  universe<P = Record<string, unknown>>(name: string): { assign(user: User): Assignment<P> } {
    return {
      assign: (user: User): Assignment<P> =>
        safeRun<Assignment<P>>(
          "flags.universe.assign",
          new AssignmentImpl(null, null, {}) as Assignment<P>,
          () =>
            (getShipeasyServerClient()?.assignUniverse(name, user) ??
              new AssignmentImpl(null, null, {})) as Assignment<P>,
        ),
    };
  },
  /**
   * Read a killswitch. Without `switchKey`, returns true when the whole
   * killswitch is killed. With `switchKey`, returns true when that specific
   * switch is on. Unknown killswitches / switches return false.
   */
  ks(name: string, switchKey?: string): boolean {
    return safeRun("flags.ks", false, () => getShipeasyServerClient()?.getKillswitch(name, switchKey) ?? false);
  },
  track(userId: string, eventName: string, props?: Record<string, unknown>): void {
    safeRun("flags.track", undefined, () => getShipeasyServerClient()?.track(userId, eventName, props));
  },
  /**
   * Evaluate all flags / configs / experiments for a user against the locally
   * cached blob. Pass the request URL to apply ?se_ks_* / ?se_cf_* / ?se_exp_*
   * overrides. Returns an empty payload when the blob hasn't been fetched yet.
   */
  evaluate(user: User, rawUrl?: string, verifiedOverrides?: OverrideMap | null): BootstrapPayload {
    const empty: BootstrapPayload = { flags: {}, configs: {}, experiments: {}, killswitches: {} };
    return safeRun("flags.evaluate", empty, () => getShipeasyServerClient()?.evaluate(user, rawUrl, verifiedOverrides) ?? empty);
  },
  /**
   * Verify a signed DevTools override cookie (`se_ov`) against this project's
   * verify key, returning the override map to feed into {@link evaluate} (or null
   * if absent/forged/expired). Accepts the bare cookie value or a `Cookie:`
   * header string. Async (Web Crypto).
   */
  verifyOverrides(cookieInput: string | null | undefined): Promise<OverrideMap | null> {
    return safeRun("flags.verifyOverrides", Promise.resolve(null), () =>
      getShipeasyServerClient()?.verifyOverrides(cookieInput) ?? Promise.resolve(null),
    );
  },
};
