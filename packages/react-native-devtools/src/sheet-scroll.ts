// Scroll awareness for the sheet's content-area drag. A drag that starts inside
// the sheet's content may move the SHEET (collapse / dismiss / grow) only while
// the content is scrolled to its top — otherwise it is the user scrolling, and
// hijacking it is the worst bug a sheet can have. Every vertical scroller inside
// the sheet reports its offset here through `useSheetScroll()`.
//
// No react-native runtime import (types only) so the registry is unit-testable.

import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import type { NativeScrollEvent, NativeSyntheticEvent } from "react-native";

/** Offsets within this many px of the top count as "at top" (sub-pixel scroll
 *  positions, iOS rubber-band settle). Negative offsets (iOS overscroll) count
 *  as at top too. */
const TOP_EPSILON = 1;

interface ScrollerState {
  offset: number;
  /** The scroller owns the pull-down gesture at its top (pull-to-refresh). */
  ownsPullDown: boolean;
}

export interface ScrollRegistry {
  register(id: object, opts?: { ownsPullDown?: boolean }): void;
  unregister(id: object): void;
  update(id: object, offset: number): void;
  /** Every mounted scroller is at its top AND none of them uses a pull-down
   *  of its own. True when nothing scrollable is mounted. */
  canPullDown(): boolean;
  /** Every mounted scroller is at its top (an upward drag would not scroll
   *  anything back into view first). */
  canPullUp(): boolean;
}

export function createScrollRegistry(): ScrollRegistry {
  const scrollers = new Map<object, ScrollerState>();
  const allAtTop = (): boolean => {
    for (const s of scrollers.values()) if (s.offset > TOP_EPSILON) return false;
    return true;
  };
  return {
    register(id, opts) {
      const ownsPullDown = opts?.ownsPullDown === true;
      const s = scrollers.get(id);
      // Re-registering (an option changed) keeps the live offset.
      if (s) s.ownsPullDown = ownsPullDown;
      else scrollers.set(id, { offset: 0, ownsPullDown });
    },
    unregister(id) {
      scrollers.delete(id);
    },
    update(id, offset) {
      const s = scrollers.get(id);
      if (s) s.offset = offset;
    },
    canPullDown() {
      for (const s of scrollers.values()) if (s.ownsPullDown) return false;
      return allAtTop();
    },
    canPullUp() {
      return allAtTop();
    },
  };
}

export const SheetScrollContext = createContext<ScrollRegistry | null>(null);

/** Props to spread onto a vertical ScrollView / FlatList rendered inside the
 *  sheet. Registration rides the returned callback `ref`, so it lives exactly
 *  as long as the scroller is mounted (a panel that swaps its list for a
 *  detail view never leaves a stale offset behind). Pass `ownsPullDown` for a
 *  list with pull-to-refresh: the sheet then never takes a downward drag from
 *  its content (header / handle / backdrop / ✕ still dismiss). Outside the
 *  sheet (a host rendering a panel itself) it is inert. */
export function useSheetScroll(opts?: { ownsPullDown?: boolean }): {
  ref: (instance: unknown) => void;
  onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
  scrollEventThrottle: number;
} {
  const registry = useContext(SheetScrollContext);
  const id = useRef<object>({}).current;
  const ownsPullDown = opts?.ownsPullDown === true;
  const owns = useRef(ownsPullDown);
  owns.current = ownsPullDown;
  const mounted = useRef(false);

  const ref = useCallback(
    (instance: unknown) => {
      if (!registry) return;
      mounted.current = instance != null;
      if (instance != null) registry.register(id, { ownsPullDown: owns.current });
      else registry.unregister(id);
    },
    [registry, id],
  );
  useEffect(() => {
    if (registry && mounted.current) registry.register(id, { ownsPullDown });
  }, [registry, id, ownsPullDown]);
  // Belt and braces: never outlive the component even if a ref was dropped.
  useEffect(() => () => registry?.unregister(id), [registry, id]);

  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      registry?.update(id, e.nativeEvent.contentOffset.y);
    },
    [registry, id],
  );
  return { ref, onScroll, scrollEventThrottle: 16 };
}
