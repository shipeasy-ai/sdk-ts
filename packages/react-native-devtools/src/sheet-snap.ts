// Snap-point and dismiss math for the devtools sheet. Pure functions (no
// react-native import) so the gesture behaviour is unit-testable: the overlay
// only feeds them PanResponder's dx/dy/vy and renders the returned "grow"
// factor and slide offset through Animated values.
//
//   grow = 0 → peek: the sheet is content-sized between 55% and 88% of the
//              available height (a short screen stays short)
//   grow = 1 → full: min == max == 100%, so even a two-field screen can be
//              pulled up to cover the app
//
// One continuous drag model, like a native sheet with two detents: a downward
// drag first collapses full → peek (DRAG_RANGE px of finger travel), and any
// travel past peek slides the sheet off the bottom — the dismiss preview.
// Release resolves to dismiss / peek / full from the PROJECTED position
// (position + velocity × PROJECTION_MS), so a quick flick behaves like a long
// pull, the way UIKit sheets project a fling.

/** Finger travel that spans peek → full. Deliberately shorter than the height
 *  it animates: the sheet should reach full screen in one comfortable pull. */
export const DRAG_RANGE = 160;

/** Travel past peek (px) that dismisses on release with no fling. */
export const DISMISS_DISTANCE = 96;

/** How far ahead (ms) a release velocity is projected. vy is px/ms, so a
 *  1 px/ms flick projects 120px of travel. */
export const PROJECTION_MS = 120;

/** A drag faster than this (px/ms) decides the snap by direction alone. */
export const SNAP_VELOCITY = 0.5;

/** Finger travel (px) before a drag is a drag rather than a tap/jitter. Small on
 *  purpose: on Android the native ScrollView intercepts at its touch slop
 *  (~8dp), so the sheet must claim a pull-down before that. */
export const DRAG_SLOP = 6;

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/** The grow factor for a drag of `dy` (RN sign convention: negative is up)
 *  starting from `from`, clamped to the snap range. */
export function growFromDrag(from: number, dy: number, range: number = DRAG_RANGE): number {
  return clamp01(from - dy / range);
}

/** Where a released drag lands: a decisive flick wins over position, otherwise
 *  the nearer snap point. */
export function snapTarget(grow: number, velocityY: number): 0 | 1 {
  if (velocityY < -SNAP_VELOCITY) return 1;
  if (velocityY > SNAP_VELOCITY) return 0;
  return grow >= 0.5 ? 1 : 0;
}

/** One frame of an in-progress drag: the sheet's grow factor and how far (px)
 *  it has slid below peek. `canDismiss: false` (the full-screen form) clamps at
 *  peek — the form shrinks back towards the sheet but never slides away. */
export function dragFrame(
  from: number,
  dy: number,
  opts: { canDismiss: boolean; range?: number },
): { grow: number; slide: number } {
  const range = opts.range ?? DRAG_RANGE;
  const pastPeek = dy - from * range;
  return {
    grow: growFromDrag(from, dy, range),
    slide: opts.canDismiss && pastPeek > 0 ? pastPeek : 0,
  };
}

export type SheetRelease = { action: "dismiss" } | { action: "snap"; to: 0 | 1 };

/** Resolve a released drag. Dismiss when the drag (or its projected fling) ends
 *  DISMISS_DISTANCE past peek — from peek or straight through from full, one
 *  gesture — unless the finger is moving back up. Everything else snaps. */
export function releaseTarget(
  from: number,
  dy: number,
  vy: number,
  opts: { canDismiss: boolean; range?: number },
): SheetRelease {
  const range = opts.range ?? DRAG_RANGE;
  if (opts.canDismiss && vy > -0.1) {
    const pastPeek = dy - from * range;
    const projected = pastPeek + Math.max(vy, 0) * PROJECTION_MS;
    if (pastPeek >= DISMISS_DISTANCE || (pastPeek > 0 && projected >= DISMISS_DISTANCE)) {
      return { action: "dismiss" };
    }
    // A hard flick from full that projects past peek: native sheets go
    // straight out rather than stopping at the lower detent.
    if (vy >= 1.5 && projected >= DISMISS_DISTANCE) return { action: "dismiss" };
  }
  return { action: "snap", to: projectedSnap(from, dy, vy, range) };
}

/** The detent nearest the PROJECTED release position — so a flick counts for
 *  its momentum, but a sheet pulled far down and nudged back up still lands on
 *  peek rather than shooting to full. */
export function projectedSnap(from: number, dy: number, vy: number, range: number = DRAG_RANGE): 0 | 1 {
  return from - (dy + vy * PROJECTION_MS) / range >= 0.5 ? 1 : 0;
}

/** Back-compat shim over {@link releaseTarget} for a drag that may dismiss. */
export function shouldDismiss(startGrow: number, dy: number, velocityY: number): boolean {
  return releaseTarget(startGrow, dy, velocityY, { canDismiss: true }).action === "dismiss";
}

/** True when the gesture was a tap rather than a drag. */
export function isHandleTap(dx: number, dy: number): boolean {
  return Math.abs(dx) < 4 && Math.abs(dy) < 4;
}

/** True once a move is a deliberate VERTICAL drag (either direction) — what the
 *  header/grab-handle zone claims. Horizontal swipes are left alone. */
export function isVerticalDrag(dx: number, dy: number): boolean {
  return Math.abs(dy) > DRAG_SLOP && Math.abs(dy) > Math.abs(dx) * 1.2;
}

/** Whether a move that started inside the sheet's CONTENT should become a sheet
 *  drag instead of a scroll — the standard iOS sheet rule: only when the
 *  content is scrolled to its top. Down collapses / dismisses; up grows the
 *  sheet, but only from peek (at full, up is just a scroll). */
export function contentShouldDrag(args: {
  dx: number;
  dy: number;
  from: number;
  canPullDown: boolean;
  canPullUp: boolean;
}): boolean {
  if (!isVerticalDrag(args.dx, args.dy)) return false;
  if (args.dy > 0) return args.canPullDown;
  return args.from === 0 && args.canPullUp;
}

/** Duration (ms) of the slide-out after a dismiss: continue at the release
 *  velocity across the remaining distance, clamped so a slow drop still
 *  finishes briskly and a fling never cuts to nothing. */
export function dismissDuration(remainingPx: number, vy: number): number {
  const speed = Math.max(vy, 1.2);
  const ms = remainingPx / speed;
  return ms < 140 ? 140 : ms > 260 ? 260 : Math.round(ms);
}
