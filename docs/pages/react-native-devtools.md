# React Native devtools

The SDK ships a shake-to-open devtools overlay for React Native / Expo apps at
feature parity with the in-browser overlay: inspect the project's live feature
flags, configs and experiments on-device, **force values live** (no reload),
inspect the identified user, watch the SDK event stream, triage the ops queue
(bugs, features, errors, alerts), and file bug reports **and feature requests** —
including a **public** path that works without any login when the project has
opted in.

| Entrypoint | What it is | Peer deps |
| --- | --- | --- |
| `@shipeasy/react-native-devtools` | `<ShipeasyDevtools/>` overlay + hooks | `react`, `react-native`, `react-hook-form`, `@hookform/resolvers`, `zod`, plus optional `expo-*`, `react-native-svg` + `react-native-safe-area-context` (below) |
| `@shipeasy/devtools-core` | Headless core (client, auth, public bug intake, form schemas) | `zod` |
| `@shipeasy/browser-devtools` | The web overlay (see its page) | — |

## Quick start

Mount the overlay once near the app root and pass your app's **own deep-link
scheme** (any custom scheme your app registers — no Shipeasy-side registration
needed) plus the public client key:

```tsx
import { useRef } from "react";
import { ShipeasyDevtools, type DevtoolsHandle } from "@shipeasy/react-native-devtools";

export function App() {
  const devtools = useRef<DevtoolsHandle>(null);
  return (
    <>
      {/* …your app… */}
      <ShipeasyDevtools
        ref={devtools}
        scheme="myapp://se-auth"
        clientKey={process.env.EXPO_PUBLIC_SHIPEASY_CLIENT_KEY ?? ""}
      />
    </>
  );
}
```

Shake the phone **several times quickly** to open the panel (expo-sensors).
Without expo-sensors — or from a debug menu — call `devtools.current?.open()`.

The logged-out home screen shows the Shipeasy mark, the public **Report a bug**
and **Request a feature** actions (when the project opted in), and a
**Connect to Shipeasy** button for team members to log in.

Install the overlay (it ships separately from `@shipeasy/sdk`, so an app that
only reads flags never pulls a UI toolchain in), the form peers it requires, and
the Expo peers you want (each degrades gracefully when absent):

```bash
npm install @shipeasy/react-native-devtools react-hook-form @hookform/resolvers
npx expo install expo-web-browser expo-crypto expo-secure-store expo-sensors expo-image-picker react-native-view-shot react-native-svg react-native-safe-area-context
```

`@shipeasy/react-native-devtools` pulls `@shipeasy/devtools-core` with it and
takes `@shipeasy/sdk` as a peer — it reads the app's live SDK state over the
globalThis bridge rather than importing the client, so there is exactly one
Engine. Keep it out of production builds the same way you would any dev tool.

- `react-hook-form` + `@hookform/resolvers` — the bug / feature forms
  (validated against the generated zod schemas).
- `react-native-svg` — the section-menu icons (the same Lucide glyphs the
  in-browser overlay uses). Absent → the menu falls back to text glyphs.
- `expo-web-browser` — required for **Log in** (the auth browser round-trip).
- `expo-crypto` — PKCE digest (falls back to `crypto.subtle` where available).
- `expo-secure-store` — keeps the session across app launches (Keychain/Keystore).
- `expo-sensors` — shake-to-open (otherwise use `ref.open()`).
- `expo-image-picker` — attach an existing image to feedback items.
- `react-native-view-shot` — **capture the current screen** as a report
  attachment (the overlay hides itself for the shot). Without it the capture
  button is hidden.
- `react-native-safe-area-context` — real window insets, so the sheet's
  bottom-most action clears the home indicator / gesture bar. Already present in
  any Expo Router app. Absent → a conservative constant inset is used.

## Sizing the sheet

The overlay is a bottom sheet with two snap points, driven by the grab handle at
its top edge:

- **Peek** (how it opens, every time) — content-sized between 55% and 88% of the
  window, so a short screen stays short and the dimmed backdrop is always there.
- **Full** — the sheet covers the whole app, status-bar strip included. Useful for
  the long screens (evaluation flows, the ops queue, a nested config tree).

**Drag the handle or header up** to grow the sheet, or just **tap** the handle to
toggle peek ↔ full. A drag that starts in the content moves the sheet only while
the content is scrolled to its top (and never from a list with pull-to-refresh),
so it never steals a scroll.

**Swipe down to dismiss** — from the handle, the header, or the content at its
top. It is one continuous gesture: from full the sheet collapses to peek, and
carrying on past peek slides it away. A quick flick counts for its momentum, so
a fast swipe from full goes straight out. You can also tap the dimmed backdrop,
or the header **✕** (always there, logged in or out). The sheet does not remember
its last size — the next open starts at peek again.

With the OS **reduce motion** setting on, the slide in and out becomes a fade and
size changes are instant.

### Bug and feature forms

**Report a bug** and **Request a feature** open as a full-screen dialog: the
sheet animates to full, respects the safe areas, lifts above the keyboard and
scrolls the focused field into view. Leaving the form — Back, or submitting —
returns the sheet to the size it had. While a form is open, swiping down shrinks
it back towards the sheet and leaving past halfway goes Back rather than
dismissing the whole overlay.

**Unsaved drafts are kept.** Whatever you typed, and the attached screenshot,
survive Back, **✕**, tapping the backdrop, a swipe and the Android hardware back
button, for the rest of the app session (in memory only — a restart clears it).
Reopening the overlay after dismissing it mid-form lands straight back in that
form with the draft restored. The only way to throw a draft away is the form's
explicit **Cancel**, which asks "Discard this bug report?" / "Discard this
feature request?" first when there is something to lose. A submitted report
clears its draft.

On **Android**, the hardware back button goes back one level (the form, a
drill-in, a section) before it closes the sheet.

If you build your own form on the headless hooks, `useBugForm` /
`useFeatureForm` accept optional `initialValues` and `initialScreenshot` to start
pre-filled.

## Logging in

**Connect to Shipeasy** runs the device-auth flow: the web auth page opens in an
auth session, the user signs in, and the page deep-links back to your `scheme`
carrying a one-time code — never the token. The SDK then exchanges the code
(PKCE, RFC 8252) for an admin key and stores it securely.

Because you pass the app's `clientKey`, the auth page resolves it to the project
that key belongs to and **locks the flow to that project** — the team member
signs in and lands straight in the overlay, with no project picker (the key *is*
the project identity, the same contract the browser overlay uses). Pass an
explicit `projectId` to override.

Because the deep link never carries the token, **any** app scheme is safe to
use — a malicious app squatting your scheme intercepts nothing usable.

## Panels

Once logged in, the overlay opens a drill-in menu with one big-tap row per
module the project has enabled (disabled modules are hidden, matching the web
overlay); tapping a row opens that panel with a **‹ Back** affordance:

- **User** — a read-only view of the exact `identify()` payload: the fields the
  app passed, plus the attributes the SDK auto-collects on every identify()
  (`anonymous_id`, locale/timezone and device context). These are the live
  targeting inputs, verbatim — nothing here is editable.
- **Feature Flags** — an **on/off switch per flag** on the row (forces the value
  live). Expanding a flag shows the full **evaluation flow** — every gate step
  (whitelist → conditions → public rollout), first-match-wins, with each
  condition marked **pass / fail** for the currently identified user (evaluated
  locally against the identify() attributes) and each rollout step's %. The
  served value + source (live vs forced override) is shown up top; **Clear
  override** restores the live value.
- **Configs** — each config drills into a **full-page nested viewer**: a
  **read-only** tree of the effective value with expand/collapse and typed leaf
  readouts, plus a **raw JSON** view. Configs are inspected, not forced, from
  the overlay.
- **Experiments** — grouped into collapsible **status sections** (Running,
  Draft, Stopped, Archived), each with a **count badge**. **Running** is open by
  default; the rest are folded (their rows stay unmounted until expanded).
  Tapping a row drills into a **full-page detail screen**: the experiment's
  metadata (universe, allocation, owner, audience, started, min sample), the
  **universe param schema** it draws from, and every **variant** as a
  collapsed-by-default card that expands to its resolved param fields (variant
  override → universe default). **Force assignment** picks a variant live;
  **Restore live** clears it.
- **Feedback** — the project's ops queue across four sub-tabs: **Bugs**,
  **Features**, **Errors**, and **Alerts** (the last two are the auto-filed
  system tickets). **Open items only** — resolved / won't-fix are never listed —
  grouped into **status sections**. A row carries a **priority left-border**
  (red critical → orange high → yellow medium) and, as its only badge, an
  **AI/PR state pill**: cyan when an agent opened a PR ready for review (a
  tappable **PR link**), amber when it posted a question back awaiting a reply,
  green when the PR **merged**. Tapping a row opens the detail (its **metadata**
  block matches the experiment detail) with inline **status / priority editing**
  (all types) and, for bugs/features, attachment previews + screenshot upload
  (expo-image-picker). The detail's Back is the sheet header's ‹ Back (no
  per-panel button) — panels drive it through the `SheetNav` context.
- **Translations** — the project's i18n profiles and their keys: pick a profile,
  search, and edit a key's value straight onto that profile. (The web overlay's
  click-to-edit-in-page mode is DOM-only and has no RN equivalent.)
- **Events** — the live SDK event stream (identify evaluations, override
  mutations), captured even while the overlay is closed.

The header shows a **⚡ N overrides** pill and an accent underline whenever any
override is active; tapping the pill opens **Active overrides** — every forced
flag / config / experiment variant this session, each clearable individually or
all at once (`OverridesPanel`, also exported).

The menu also carries the public **Report a bug** / **Request a feature** rows,
and **Log out** at its foot.

## Live values and forcing

Live state comes from the app's configured `@shipeasy/sdk/client` singleton via
a `globalThis` bridge — the overlay never imports the client module. On the
web, devtools overrides ride URL params and reload the page; React Native has
no URL, so the RN overlay drives the Engine's **programmatic overrides**
instead: forcing a flag or experiment variant applies immediately and notifies
`onChange` subscribers, so a running app that reads through `getFlag` /
`universe(...).assign()` re-renders with the forced value. Forcing a variant
passes that variant's **param overrides**, so the assignment delivers the
variant's real values (layered over the universe defaults), not just the
defaults. Configs are read-only in the RN overlay. If the app hasn't configured
the client SDK, panels still list the project's resources but hide live values
and forcing.

## Public bug reports and feature requests

The **Report a bug** and **Request a feature** actions appear on the logged-out
home screen only when the project allows it: flip **Settings → Allow public
tickets** in the dashboard and mint a client key carrying the
`tickets:public_create` scope. The overlay learns the setting from the SDK's own
evaluate call (no extra request) via `useDevtoolsCapabilities()`. Submissions
are force-filed as `pending_approval` and human-reviewed. Logged-in users can
always file both (full authed path), also from the Feedback panel.

The forms are react-hook-form over the same generated schemas the web devtools
overlay validates with (`title` required; the rest optional). The reporter email
is sourced from the app's `identify()` payload (its `email` attribute, read via
the engine bridge — also exposed as the `useIdentityEmail()` hook): when the app
has identified an email the form doesn't ask for it, and only shows the email
field otherwise.

A public report also carries the reporter's identity automatically: the whole
`identify()` payload rides along as `user`, and Shipeasy snapshots the flags,
kill switches and experiments that user had on onto the ticket, where triage
and the agent working it can see them. Calling `submitPublicBug` /
`submitPublicFeature` from `@shipeasy/devtools-core` yourself does the same;
pass `user` to override it or `user: null` to file without it.

### Attaching a screenshot

When logged in, the forms show an **Attach a screenshot** button
(react-native-view-shot). Tapping it hides the overlay, captures the current app
screen, and previews a thumbnail; the submit uploads it as a report attachment,
visible in the dashboard's feedback detail. The public (logged-out) path takes
no attachments — the intake is JSON only.

## Hooks

Building your own surface instead of the stock panel? The same hooks power it:

```tsx
import {
  useDevtoolsAuth,
  useDevtoolsCapabilities,
  useEngineBridge,
  useEventLog,
  useGates,
  useBugForm,
  useShakeToOpen,
} from "@shipeasy/react-native-devtools";

const auth = useDevtoolsAuth({ scheme: "myapp://se-auth" });
const gates = useGates(auth.client);          // { data, loading, error, refresh }
const caps = useDevtoolsCapabilities();       // { allowPublicTickets } | null
const bridge = useEngineBridge();             // live values + overrides, or null
const events = useEventLog();                 // the captured SDK event feed
useShakeToOpen(() => setOpen(true));          // no-op without expo-sensors
```

`useBugForm()` / `useFeatureForm()` return a react-hook-form instance (`form`)
plus the submit-path glue — drive custom fields with
`<Controller control={form.control} …>`. Additional queries: `useProject`,
`useUniverses`, `useFeatureRequests`, `useBugDetail`, `useFeatureDetail`,
`useProfiles`, `useI18nKeys`.

The framework-agnostic core (`@shipeasy/devtools-core`) exposes the pieces
underneath — `DevtoolsClient`, `startDeviceAuth`, `submitPublicBug`,
`submitPublicFeature`, the zod form schemas, and the engine-bridge readers — for
non-React hosts.

## Theming

The overlay is self-contained (dark, brand-violet) and never inherits the host
app's styles. Override tokens with the `theme` prop:

```tsx
<ShipeasyDevtools scheme="myapp://se-auth" theme={{ accent: "#22d3ee", radius: 8 }} />
```
