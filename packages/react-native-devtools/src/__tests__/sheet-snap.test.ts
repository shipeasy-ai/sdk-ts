import { describe, expect, it } from "vitest";
import {
  DISMISS_DISTANCE,
  DRAG_RANGE,
  contentShouldDrag,
  dismissDuration,
  dragFrame,
  growFromDrag,
  isHandleTap,
  isVerticalDrag,
  projectedSnap,
  releaseTarget,
  shouldDismiss,
  snapTarget,
} from "../sheet-snap";

describe("growFromDrag", () => {
  it("grows on an upward drag (negative dy)", () => {
    expect(growFromDrag(0, -DRAG_RANGE / 2)).toBeCloseTo(0.5);
    expect(growFromDrag(0, -DRAG_RANGE)).toBe(1);
  });

  it("shrinks on a downward drag", () => {
    expect(growFromDrag(1, DRAG_RANGE / 4)).toBeCloseTo(0.75);
    expect(growFromDrag(1, DRAG_RANGE)).toBe(0);
  });

  it("clamps past both snap points", () => {
    expect(growFromDrag(1, -600)).toBe(1);
    expect(growFromDrag(0, 600)).toBe(0);
  });
});

describe("snapTarget", () => {
  it("follows a decisive flick over position", () => {
    expect(snapTarget(0.1, -1.2)).toBe(1);
    expect(snapTarget(0.9, 1.2)).toBe(0);
  });

  it("otherwise lands on the nearer point", () => {
    expect(snapTarget(0.49, 0)).toBe(0);
    expect(snapTarget(0.5, 0)).toBe(1);
  });
});

describe("dragFrame", () => {
  it("slides the sheet down only past peek, one continuous gesture from full", () => {
    // From full: the first DRAG_RANGE px collapse, the rest slides.
    expect(dragFrame(1, DRAG_RANGE / 2, { canDismiss: true })).toEqual({ grow: 0.5, slide: 0 });
    expect(dragFrame(1, DRAG_RANGE + 40, { canDismiss: true })).toEqual({ grow: 0, slide: 40 });
    // From peek every px down is the dismiss preview.
    expect(dragFrame(0, 30, { canDismiss: true })).toEqual({ grow: 0, slide: 30 });
  });

  it("never slides on an upward drag", () => {
    expect(dragFrame(0, -80, { canDismiss: true })).toEqual({ grow: 0.5, slide: 0 });
  });

  it("clamps at peek when the sheet can't dismiss (the full-screen form)", () => {
    expect(dragFrame(1, 600, { canDismiss: false })).toEqual({ grow: 0, slide: 0 });
  });
});

describe("releaseTarget", () => {
  const dismissable = { canDismiss: true };

  it("dismisses a deliberate pull past peek", () => {
    expect(releaseTarget(0, DISMISS_DISTANCE + 1, 0, dismissable)).toEqual({ action: "dismiss" });
  });

  it("dismisses a short flick down from peek (velocity projection)", () => {
    expect(releaseTarget(0, 20, 1.4, dismissable)).toEqual({ action: "dismiss" });
  });

  it("springs back when released early", () => {
    expect(releaseTarget(0, 40, 0.2, dismissable)).toEqual({ action: "snap", to: 0 });
  });

  it("springs back when the finger is moving back up, however far it went", () => {
    expect(releaseTarget(0, 200, -0.6, dismissable)).toEqual({ action: "snap", to: 0 });
  });

  it("dismisses straight through from full in one long drag", () => {
    expect(releaseTarget(1, DRAG_RANGE + DISMISS_DISTANCE + 10, 0, dismissable)).toEqual({
      action: "dismiss",
    });
  });

  it("from full, a moderate drag down only collapses to peek", () => {
    expect(releaseTarget(1, 60, 1.0, dismissable)).toEqual({ action: "snap", to: 0 });
    expect(releaseTarget(1, 30, 0, dismissable)).toEqual({ action: "snap", to: 1 });
  });

  it("from full, a hard fling goes straight out like a native sheet", () => {
    expect(releaseTarget(1, 60, 2.2, dismissable)).toEqual({ action: "dismiss" });
  });

  it("never dismisses when dismissal is off (the full-screen form) — it snaps", () => {
    expect(releaseTarget(1, 900, 3, { canDismiss: false })).toEqual({ action: "snap", to: 0 });
    expect(releaseTarget(1, 40, 0, { canDismiss: false })).toEqual({ action: "snap", to: 1 });
  });

  it("an upward drag from peek grows to full", () => {
    expect(releaseTarget(0, -120, 0, dismissable)).toEqual({ action: "snap", to: 1 });
  });
});

describe("shouldDismiss (back-compat)", () => {
  it("matches releaseTarget's dismiss decision", () => {
    expect(shouldDismiss(0, 120, 0.1)).toBe(true);
    expect(shouldDismiss(0, 20, 1.4)).toBe(true);
    expect(shouldDismiss(0, 40, 0.2)).toBe(false);
    expect(shouldDismiss(1, 30, 0.2)).toBe(false);
  });
});

describe("isHandleTap", () => {
  it("treats a travel-free press as a tap", () => {
    expect(isHandleTap(0, 0)).toBe(true);
    expect(isHandleTap(2, -3)).toBe(true);
  });

  it("treats real travel as a drag", () => {
    expect(isHandleTap(0, -12)).toBe(false);
  });
});

describe("isVerticalDrag", () => {
  it("needs real vertical travel", () => {
    expect(isVerticalDrag(0, 3)).toBe(false);
    expect(isVerticalDrag(0, 10)).toBe(true);
    expect(isVerticalDrag(1, -10)).toBe(true);
  });

  it("leaves horizontal swipes alone", () => {
    expect(isVerticalDrag(30, 12)).toBe(false);
  });
});

describe("contentShouldDrag", () => {
  const atTop = { canPullDown: true, canPullUp: true };

  it("pulls the sheet down only when the content is at its top", () => {
    expect(contentShouldDrag({ dx: 0, dy: 12, from: 0, ...atTop })).toBe(true);
    expect(contentShouldDrag({ dx: 0, dy: 12, from: 1, ...atTop })).toBe(true);
    expect(
      contentShouldDrag({ dx: 0, dy: 12, from: 0, canPullDown: false, canPullUp: false }),
    ).toBe(false);
  });

  it("grows the sheet on an upward drag only from peek — at full, up is a scroll", () => {
    expect(contentShouldDrag({ dx: 0, dy: -12, from: 0, ...atTop })).toBe(true);
    expect(contentShouldDrag({ dx: 0, dy: -12, from: 1, ...atTop })).toBe(false);
  });

  it("never takes a scroll that isn't at the top", () => {
    expect(
      contentShouldDrag({ dx: 0, dy: -12, from: 0, canPullDown: false, canPullUp: false }),
    ).toBe(false);
  });

  it("ignores jitter and horizontal swipes", () => {
    expect(contentShouldDrag({ dx: 0, dy: 3, from: 0, ...atTop })).toBe(false);
    expect(contentShouldDrag({ dx: 40, dy: 12, from: 0, ...atTop })).toBe(false);
  });
});

describe("dismissDuration", () => {
  it("is brisk for a slow drop and never instant for a fling", () => {
    expect(dismissDuration(800, 0)).toBe(260);
    expect(dismissDuration(800, 20)).toBe(140);
    expect(dismissDuration(400, 2)).toBe(200);
  });
});

describe("projectedSnap", () => {
  it("counts a flick's momentum", () => {
    expect(projectedSnap(0, -20, -1.2)).toBe(1);
    expect(projectedSnap(1, 20, 1.2)).toBe(0);
  });

  it("lands on the nearer detent for a slow release", () => {
    expect(projectedSnap(0, -60, 0)).toBe(0);
    expect(projectedSnap(0, -100, 0)).toBe(1);
  });
});
