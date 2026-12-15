// Events module (browser) — `track()` custom metrics and the auto-collected
// guardrail metrics (web vitals + engagement).
//
//   import { eventsModule } from "@shipeasy/sdk/client/events";
//   shipeasy({ clientKey, modules: [eventsModule] });
//   new Client(user).track("checkout_completed", { amount: 42 });

import type { EventBuffer } from "./buffer";
import type { ClientModule, Engine } from "./core";
import type { AutoCollectGroups, User } from "./types";

function installAutoGuardrails(
  buffer: EventBuffer,
  userId: string,
  anonId: string,
  groups: AutoCollectGroups,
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


/** One engine's metric events over core's shared `/collect` buffer. */
export class EventsState {
  private guardrailsInstalled = false;

  constructor(private readonly engine: Engine) {}

  track(eventName: string, props?: Record<string, unknown>): void {
    const e = this.engine;
    if (e.offline) return; // no-op when the network is disabled
    e.buffer.pushMetric(eventName, e.userId, e.anonId, e.stripPrivate(props));
  }

  /** Install the vitals / engagement collectors once, after the first identify. */
  onIdentify(_user: User): void {
    const e = this.engine;
    const groups = e.autoGuardrailGroups;
    if (this.guardrailsInstalled || !(groups.vitals || groups.engagement)) return;
    this.guardrailsInstalled = true;
    installAutoGuardrails(
      e.buffer,
      e.userId,
      e.anonId,
      { vitals: groups.vitals, engagement: groups.engagement, errors: false },
      e.autoCollectAlways,
    );
  }
}

/** The events module. Pass it to `shipeasy({ modules: [...] })`. */
export const eventsModule: ClientModule<EventsState> = {
  name: "events",
  create: (engine) => new EventsState(engine),
};
