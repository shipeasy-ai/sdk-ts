// Bug-reports module (browser) — public bug / feature intake with the client
// key. The visitor's identified user rides along automatically, and Shipeasy
// snapshots the flags / kill switches / experiments they had on onto the ticket.
//
//   import { bugReportsModule, submitPublicBug } from "@shipeasy/sdk/client/bug-reports";
//   shipeasy({ clientKey, modules: [bugReportsModule] });
//   await submitPublicBug({ title: "Checkout button does nothing" });
//
// The project must opt in (Settings → public tickets) and the client key must
// carry the `tickets:public_create` scope; otherwise these reject with
// `PublicTicketsDisabled`.

import {
  PublicTicketsDisabled,
  submitPublicBug as submitBug,
  submitPublicFeature as submitFeature,
  type PublicBugInput,
  type PublicBugResult,
  type PublicFeatureInput,
  type SubmitPublicBugOptions,
} from "../devtools-contract/public-report";
import { getShipeasyClient, type ClientModule, type Engine } from "./core";

export { PublicTicketsDisabled };
export type { PublicBugInput, PublicBugResult, PublicFeatureInput, ReporterUser, TicketScope } from "../devtools-contract/public-report";

/** Per-call options; the client key defaults to the configured one. */
export type PublicReportOptions = Partial<SubmitPublicBugOptions>;

/** One engine's intake settings (the client key it files with). */
export class BugReportsState {
  constructor(readonly engine: Engine) {}
}

/** The bug-reports module. Pass it to `shipeasy({ modules: [...] })`. */
export const bugReportsModule: ClientModule<BugReportsState> = {
  name: "bugReports",
  create: (engine) => new BugReportsState(engine),
};

function resolve(opts: PublicReportOptions | undefined, api: string): SubmitPublicBugOptions {
  const engine = getShipeasyClient();
  const state = engine?.module(bugReportsModule);
  const clientKey = opts?.clientKey ?? state?.engine.sdkKey;
  if (!clientKey) {
    throw new Error(
      `[shipeasy] ${api}() needs a client key — add bugReportsModule to shipeasy({ clientKey, modules: [...] }) or pass { clientKey }.`,
    );
  }
  return { ...opts, clientKey };
}

/** File a public bug report. Rejects with `PublicTicketsDisabled` when the project hasn't opted in. */
export function submitPublicBug(
  input: PublicBugInput,
  opts?: PublicReportOptions,
): Promise<PublicBugResult> {
  return submitBug(input, resolve(opts, "submitPublicBug"));
}

/** File a public feature request through the same intake. */
export function submitPublicFeature(
  input: PublicFeatureInput,
  opts?: PublicReportOptions,
): Promise<PublicBugResult> {
  return submitFeature(input, resolve(opts, "submitPublicFeature"));
}
