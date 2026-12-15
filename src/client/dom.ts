// Tiny DOM helpers shared by core and the modules (no-ops outside a DOM).

/** True only in a real DOM environment with event wiring (false under React Native). */
export function hasDomEvents(): boolean {
  return typeof window !== "undefined" && typeof window.addEventListener === "function";
}

/** `window.addEventListener`, a no-op when the runtime has no DOM (React Native). */
export function onWindow(
  type: string,
  handler: EventListenerOrEventListenerObject,
  opts?: boolean | AddEventListenerOptions,
): void {
  try {
    if (hasDomEvents()) window.addEventListener(type, handler, opts);
  } catch {}
}

/** `document.addEventListener`, a no-op when there is no DOM (React Native). */
export function onDocument(
  type: string,
  handler: EventListenerOrEventListenerObject,
  opts?: boolean | AddEventListenerOptions,
): void {
  try {
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener(type, handler, opts);
    }
  } catch {}
}

/** `window.dispatchEvent(new CustomEvent(type))`, a no-op when there is no DOM.
 *  React Native's bare `window` has neither `dispatchEvent` nor `CustomEvent`,
 *  so both are feature-detected — dispatching a state-change event that only the
 *  browser devtools/framework adapters listen for is meaningless off-DOM. */
export function dispatchWindow(type: string): void {
  try {
    if (
      hasDomEvents() &&
      typeof window.dispatchEvent === "function" &&
      typeof CustomEvent === "function"
    ) {
      window.dispatchEvent(new CustomEvent(type));
    }
  } catch {}
}

// ---- EventBuffer ----

