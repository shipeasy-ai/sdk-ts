// Shipeasy browser SDK — the all-in-one entry (`@shipeasy/sdk/client`).
//
// Loads core plus EVERY module and makes them the default, so
// `shipeasy({ clientKey })` / `configure({ clientKey })` behave exactly as before
// modules existed. To ship only what you use, import from the per-module
// entries instead: `@shipeasy/sdk/client/core` + `/client/flags`,
// `/client/experiments`, `/client/events`, `/client/errors`, `/client/i18n`,
// `/client/bug-reports`.

import { logger, safeRun } from "../logger";
import { AssignmentImpl } from "./assignment";
import { bugReportsModule } from "./bug-reports";
import {
  Engine,
  configureShipeasy,
  getBootstrap,
  getShipeasyClient,
  isMountedAndReady,
  notifyMounted,
  subscribeStandalone,
} from "./core";
import { errorsModule } from "./errors";
import { eventsModule } from "./events";
import { experimentsModule } from "./experiments";
import { flagsModule } from "./flags";
import { i18nModule } from "./i18n";
import { readConfigOverride, readGateOverride } from "./release";
import type { Assignment, EngineOptions, FlagDetail, User } from "./types";

/** Every browser module, in registration order. The barrel's default. */
export const allClientModules = [
  flagsModule,
  experimentsModule,
  eventsModule,
  errorsModule,
  i18nModule,
  bugReportsModule,
] as const;
Engine.defaultModules = allClientModules;

export * from "./entry-core";
export * from "./flags";
export * from "./experiments";
export * from "./events";
export * from "./errors";
export * from "./i18n";
export * from "./bug-reports";

// ---- Legacy `flags` facade ----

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
    if (!getShipeasyClient()) {
      logger.warn("[shipeasy] flags.identify called before configureShipeasy()");
      return Promise.resolve();
    }
    return getShipeasyClient()!.identify(user);
  },
  /**
   * Read a feature gate.
   * Priority: bootstrap → CDN/URL-override (post-mount) → false.
   * Bootstrap is safe before mount because the server rendered with the same values.
   * Everything else gates on isMountedAndReady() to prevent hydration mismatches on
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
      if (isMountedAndReady()) {
        const forced = getShipeasyClient() ? getShipeasyClient()!.forcedFlag(name) : (readGateOverride(name) ?? undefined);
        if (forced !== undefined) return forced;
      }
      if (bs !== null && name in bs.flags) return bs.flags[name];
      if (!isMountedAndReady()) return defaultValue;
      if (getShipeasyClient()) return getShipeasyClient()!.getFlag(name, defaultValue); // evalResult (overrides handled above)
      return defaultValue;
    });
  },
  /** Evaluate a gate and report why (value + reason). See {@link FlagDetail}. */
  getDetail(name: string): FlagDetail {
    return safeRun<FlagDetail>("flags.getDetail", { value: false, reason: "CLIENT_NOT_READY" }, () => {
      if (getShipeasyClient()) return getShipeasyClient()!.getFlagDetail(name);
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
    if (!isMountedAndReady()) return undefined;
    if (getShipeasyClient()) return getShipeasyClient()!.getConfig(name, decode);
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
            (getShipeasyClient()
              ? getShipeasyClient()!.universe(name).assign(opts)
              : new AssignmentImpl(null, null, {})) as Assignment<P>,
        ),
    };
  },
  track(eventName: string, props?: Record<string, unknown>): void {
    safeRun("flags.track", undefined, () => getShipeasyClient()?.track(eventName, props));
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
      if (!isMountedAndReady()) return false;
      return getShipeasyClient()?.getKillswitch(name, switchKey) ?? false;
    });
  },
  flush(): Promise<void> {
    return getShipeasyClient()?.flush() ?? Promise.resolve();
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
    notifyMounted();
  },
  /** Subscribe for change notifications (identify/override). Used by framework adapters. */
  subscribe(listener: () => void): () => void {
    if (getShipeasyClient()) return getShipeasyClient()!.subscribe(listener);
    // No client configured — still wire se:override:change so devtools can trigger re-renders.
    return subscribeStandalone(listener);
  },
  /** True once identify() has completed and flags are available. */
  get ready(): boolean {
    return getShipeasyClient()?.ready ?? false;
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

