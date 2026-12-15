// Experiments module (browser) — universes, `assign()`, exposures.
//
//   import { experimentsModule } from "@shipeasy/sdk/client/experiments";
//   shipeasy({ clientKey, modules: [experimentsModule] });
//   new Client(user).universe("checkout").assign().get("cta_label");

import { AssignmentImpl } from "./assignment";
import { requireModule, type ClientModule, type Engine } from "./core";
import { readExpOverride, releaseModule, type ReleaseState } from "./release";
import type { Assignment } from "./types";

/** One engine's universe assignment over the evaluate result. */
export class ExperimentsState {
  // Programmatic overrides — win over URL overrides, the eval result and
  // exposure logging.
  readonly overrides = new Map<string, { group: string; params: Record<string, unknown> }>();
  private readonly release: ReleaseState;
  private readonly disableAutoExposure: boolean;

  constructor(private readonly engine: Engine) {
    this.release = engine.module(releaseModule)!;
    this.disableAutoExposure = engine.options.disableAutoExposure === true;
  }

  assignUniverse(name: string, opts?: { logExposure?: boolean }): Assignment {
    this.engine.telemetry.emit("experiment", name);
    const result = this.release.result;
    const defaults = result?.universes?.[name]?.defaults ?? {};

    // Programmatic override wins: an override on any experiment mapped to this
    // universe forces its variant (no exposure — an explicit in-code decision).
    for (const [expName, pov] of this.overrides) {
      if (result?.experiments[expName]?.universe !== name) continue;
      return new AssignmentImpl(expName, pov.group, { ...defaults, ...pov.params });
    }
    // URL-forced variant (?se_exp_<name>=variant) — keyed by experiment name.
    for (const [expName, entry] of Object.entries(result?.experiments ?? {})) {
      if (entry.universe !== name) continue;
      const ov = readExpOverride(expName);
      if (ov !== null) return new AssignmentImpl(expName, ov, { ...defaults, ...entry.params });
    }

    // Real enrolment: the ≤1 experiment in this universe the visitor is in.
    for (const [expName, entry] of Object.entries(result?.experiments ?? {})) {
      if (entry.universe !== name || !entry.inExperiment) continue;
      const shouldLog = opts?.logExposure ?? !this.disableAutoExposure;
      if (shouldLog) {
        this.engine.buffer.pushExposure(expName, entry.group, this.engine.userId, this.engine.anonId);
      }
      // Params are already merged (universe defaults ⊕ variant) by the edge.
      return new AssignmentImpl(expName, entry.group, entry.params);
    }
    return new AssignmentImpl(null, null, defaults);
  }
}

/** The experiments module. Pass it to `shipeasy({ modules: [...] })`. */
export const experimentsModule: ClientModule<ExperimentsState> = {
  name: "experiments",
  requires: [releaseModule],
  create: (engine) => new ExperimentsState(engine),
};

/**
 * Force a universe assignment onto `group` of experiment `name` with `params`,
 * ignoring URL overrides, the eval result and exposure logging.
 */
export function overrideExperiment(name: string, group: string, params: Record<string, unknown>): void {
  requireModule(experimentsModule, "overrideExperiment").overrides.set(name, { group, params });
}

export { readExpOverride } from "./release";
