// Events module — `track()` custom metric events.
//
//   import { eventsModule } from "@shipeasy/sdk/server/events";
//   configure({ apiKey, modules: [eventsModule] });
//   new Client(user).track("checkout_completed", { amount: 42 });

import type { Engine, ServerModule, ServerModuleInstance } from "./core";

/** One engine's metric-event sender (over core's shared `/collect` transport). */
export class EventsState {
  constructor(private readonly engine: Engine) {}

  track(userId: string, eventName: string, props?: Record<string, unknown>): void {
    if (this.engine.offline) return; // no-op when the network is disabled
    const safeProps = this.engine.stripPrivate(props);
    this.engine.sendEvents(
      [
        {
          type: "metric",
          event_name: eventName,
          user_id: userId,
          ts: Date.now(),
          ...(safeProps !== undefined ? { properties: safeProps } : {}),
        },
      ],
      "track",
    );
  }
}

/** The events module. Pass it to `configure({ modules: [...] })`. */
export const eventsModule: ServerModule<EventsState> = {
  name: "events",
  create: (engine) => new EventsState(engine),
};
