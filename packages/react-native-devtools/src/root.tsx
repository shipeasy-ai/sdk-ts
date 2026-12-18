// <ShipeasyDevtools/> — the mount-once overlay root. Listens for a fast
// repeated shake (expo-sensors, optional) and presents the devtools sheet:
//
//   logged out → [ Log in to Shipeasy ]  (device-auth via the app's own scheme)
//                [ Report a bug ]        (only when the project opted into
//                                         public tickets — devtools.allow_public_tickets)
//   logged in  → User / Gates / Configs / Experiments / Feedback / I18n /
//                Events panels (gated by the project's enabled modules) +
//                Report a bug
//
// Hosts without expo-sensors (or wanting a menu entry) call `ref.open()`.
//
// The sheet behaves like a native bottom sheet with two detents (see
// ./sheet-snap for the math):
//   - it opens at PEEK (content-sized); drag the grab handle / header up, or tap
//     the handle, for FULL; drag down to collapse, and on past peek to dismiss
//     (one continuous gesture, velocity-projected like UIKit)
//   - a drag that starts in the content moves the sheet only while the content
//     is scrolled to its top (./sheet-scroll), so it never hijacks a scroll
//   - tapping the dimmed backdrop dismisses; ✕ is always in the header
//   - the bug / feature forms present FULL SCREEN while being edited and hand
//     the size back when left or submitted; their drafts survive every
//     dismissal (./form-draft)
//   - Android hardware back pops one level (the form first), then closes
//   - reduced motion swaps the slides for fades

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode, RefObject } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import type { GestureResponderHandlers, PanResponderGestureState } from "react-native";
import type { ConfigRecord, ExperimentRecord, ProjectModules } from "@shipeasy/devtools-core/types";
import { BugForm } from "./bug-form";
import { FeatureForm } from "./feature-form";
import { ConfigViewerScreen } from "./config-viewer";
import { ExperimentDetailScreen } from "./experiment-detail";
import { GatesPanel, ConfigsPanel, ExperimentsPanel } from "./panels";
import { FeedbackPanel } from "./feedback-panel";
import { I18nPanel } from "./i18n-panel";
import { UserPanel } from "./user-panel";
import { EventsPanel } from "./events-panel";
import { OverridesPanel } from "./overrides-panel";
import { resolveTheme } from "./theme";
import type { DevtoolsTheme } from "./theme";
import { canCaptureScreen, captureScreenShot, getSafeAreaInsets } from "./expo-adapters";
import {
  contentShouldDrag,
  dismissDuration,
  dragFrame,
  isVerticalDrag,
  releaseTarget,
} from "./sheet-snap";
import { SheetScrollContext, createScrollRegistry, useSheetScroll } from "./sheet-scroll";
import { FormHostContext, createDraftStore } from "./form-draft";
import type { ActiveForm, FormHost, FormKind } from "./form-draft";
import { Icon } from "./icons";
import type { DevtoolsIconName } from "./icons";
import {
  ScreenCaptureContext,
  SheetNavContext,
  ensureEventCapture,
  useDevtoolsAuth,
  useDevtoolsCapabilities,
  useEngineBridge,
  useProject,
  useShakeToOpen,
} from "./hooks";
import type { DevtoolsConfig, ScreenCapture, SheetNav, ShakeOptions } from "./hooks";
import { Button, Muted, ThemeContext, Title, useTheme } from "./ui";

export interface DevtoolsHandle {
  open(): void;
  close(): void;
}

export interface ShipeasyDevtoolsProps {
  /** The HOST APP's own deep-link redirect URI (any custom scheme the app
   *  registered — e.g. `acme://se-auth`). Used by the login round-trip. */
  scheme: string;
  /** Public client key (`sdk_client_*`) — enables the logged-out public bug
   *  path. Must carry the `tickets:public_create` scope. */
  clientKey?: string;
  /** Pre-select a project on the login page. */
  projectId?: string;
  /** Edge worker origin override (default `https://api.shipeasy.ai`). */
  edgeBaseUrl?: string;
  /** Admin origin override (default `https://shipeasy.ai`). */
  adminBaseUrl?: string;
  /** Theme overrides merged over the built-in dark theme. */
  theme?: Partial<DevtoolsTheme>;
  /** Shake detection tuning; `{ enabled: false }` for imperative-only opening. */
  shake?: ShakeOptions;
  /** Extra context attached to bug reports (app version, build, …). */
  bugContext?: Record<string, unknown>;
}

// The two snap points, as fractions of the sheet's PARENT (the keyboard-avoiding
// view) rather than of the window: with the keyboard up that parent is already
// shorter, so a full-screen sheet still ends above the keyboard instead of
// overflowing behind it. Peek is content-sized between the two bounds.
const PEEK_MIN = "55%";
const PEEK_MAX = "88%";
const FULL = "100%";

const BACKDROP = "rgba(0,0,0,0.55)";

// Used when react-native-safe-area-context isn't installed: enough bottom room
// to clear an iPhone home indicator, a hair on Android (where the gesture bar
// only overlaps in edge-to-edge mode).
const FALLBACK_INSETS = Platform.OS === "ios" ? { top: 20, bottom: 24 } : { top: 0, bottom: 12 };

type Screen =
  | "home"
  | "bug"
  | "feature"
  | "user"
  | "gates"
  | "configs"
  | "experiments"
  | "feedback"
  | "i18n"
  | "events"
  | "overrides";

const FORM_SCREEN: Record<FormKind, Screen> = { bug: "bug", feature: "feature" };

// The devtools modules, rendered as a drill-in menu (one big-tap row each) —
// far friendlier on a phone than a cramped horizontal tab strip. The icon is
// the row's leading badge (same Lucide set as the in-browser overlay);
// `module` gates visibility on the project's config.
const SECTIONS: Array<{
  key: Screen;
  label: string;
  icon: DevtoolsIconName;
  module: keyof ProjectModules;
}> = [
  { key: "user", label: "User", icon: "user", module: "user" },
  { key: "gates", label: "Feature Flags", icon: "gates", module: "gates" },
  { key: "configs", label: "Configs", icon: "configs", module: "configs" },
  { key: "experiments", label: "Experiments", icon: "experiments", module: "experiments" },
  { key: "feedback", label: "Feedback", icon: "feedback", module: "feedback" },
  { key: "i18n", label: "Translations", icon: "i18n", module: "translations" },
  { key: "events", label: "Events", icon: "events", module: "events" },
];

/** iOS "Reduce Motion" / Android "Remove animations", live. */
function useReducedMotion(): RefObject<boolean> {
  const reduced = useRef(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        if (alive) reduced.current = on;
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (on: boolean) => {
      reduced.current = on;
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduced;
}

/** Whether the software keyboard is up — the sheet drops its home-indicator
 *  padding then (the keyboard covers that strip). */
function useKeyboardVisible(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const show = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hide = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const a = Keyboard.addListener(show, () => setUp(true));
    const b = Keyboard.addListener(hide, () => setUp(false));
    return () => {
      a.remove();
      b.remove();
    };
  }, []);
  return up;
}

export const ShipeasyDevtools = forwardRef<DevtoolsHandle, ShipeasyDevtoolsProps>(
  function ShipeasyDevtools(props, ref) {
    const [visible, setVisible] = useState(false);
    const visibleRef = useRef(false);
    visibleRef.current = visible;
    const [screen, setScreen] = useState<Screen>("home");
    const theme = useMemo(() => resolveTheme(props.theme), [props.theme]);
    const reducedMotion = useReducedMotion();
    const keyboardUp = useKeyboardVisible();
    // Off-screen distance for the slide in/out (and the backdrop's fade curve).
    const { height: windowHeight } = useWindowDimensions();
    const offscreen = Math.max(windowHeight, 1);

    // Start the events ring at mount so activity before the first open shows.
    ensureEventCapture();

    // ── sheet geometry ───────────────────────────────────────────────────────
    // `grow` drives every size-ish style: 0 = peek (content-sized, 55…88% of
    // the available height), 1 = full. `slide` is the sheet's translateY: the
    // slide in / out and the drag-past-peek dismiss preview; the backdrop's dim
    // follows it. `fade` is the reduced-motion presentation (opacity instead of
    // a slide). All JS-driven: layout props (min/maxHeight, radius, padding)
    // can't run on the native driver, and one driver keeps them in lockstep.
    const insets = useMemo(() => getSafeAreaInsets() ?? FALLBACK_INSETS, []);
    const grow = useRef(new Animated.Value(0)).current;
    const slide = useRef(new Animated.Value(offscreen)).current;
    const fade = useRef(new Animated.Value(1)).current;
    // Mirror of `grow`'s settled value — a gesture needs it synchronously, and
    // Animated.Value has no public getter.
    const growAt = useRef<0 | 1>(0);
    // The snap point the user picked for the SHEET — restored when a form,
    // which always presents full, hands the size back.
    const sheetSnap = useRef<0 | 1>(0);
    // Mirrors the settled snap point for the handle's accessibility label and
    // the backdrop's hit area (the visuals all ride the Animated values).
    const [atFull, setAtFull] = useState(false);

    const settle = useCallback(
      (to: 0 | 1) => {
        growAt.current = to;
        setAtFull(to === 1);
        if (reducedMotion.current) {
          grow.setValue(to);
          return;
        }
        Animated.spring(grow, {
          toValue: to,
          bounciness: 0,
          speed: 14,
          useNativeDriver: false,
        }).start();
      },
      [grow, reducedMotion],
    );

    const springSlideHome = useCallback(() => {
      if (reducedMotion.current) {
        slide.setValue(0);
        return;
      }
      Animated.spring(slide, {
        toValue: 0,
        bounciness: 0,
        speed: 18,
        useNativeDriver: false,
      }).start();
    }, [reducedMotion, slide]);

    // ── forms: drafts + full-screen presentation ─────────────────────────────
    const drafts = useRef(createDraftStore()).current;
    const activeFormRef = useRef<ActiveForm | null>(null);
    const [activeForm, setActiveForm] = useState<FormKind | null>(null);
    const formMode = activeForm !== null;
    const formModeRef = useRef(false);
    formModeRef.current = formMode;
    const formHost = useMemo<FormHost>(
      () => ({
        drafts,
        registerForm(form) {
          activeFormRef.current = form;
          setActiveForm(form.kind);
          return () => {
            if (activeFormRef.current !== form) return;
            activeFormRef.current = null;
            setActiveForm(null);
          };
        },
      }),
      [drafts],
    );
    // A form presents full screen; leaving or submitting it hands the size
    // back to whatever the sheet was at. Animated — `settle` springs.
    useEffect(() => {
      settle(activeForm ? 1 : sheetSnap.current);
    }, [activeForm, settle]);
    // Where `open()` lands after a dismissal that interrupted an edited form.
    const resumeScreen = useRef<Screen | null>(null);

    const scrollRegistry = useRef(createScrollRegistry()).current;
    // The sheet's in-sheet Back (Sheet publishes it): pops one level — the
    // form, a drill-in, a section — and reports whether there was one.
    const backRef = useRef<(() => boolean) | null>(null);

    // ── present / dismiss ────────────────────────────────────────────────────
    // Bumped by every open and dismiss so a stale slide-out's completion never
    // hides a sheet that was reopened mid-animation.
    const presentGen = useRef(0);
    const dismissing = useRef(false);

    const open = useCallback(() => {
      presentGen.current += 1;
      dismissing.current = false;
      const target = resumeScreen.current ?? "home";
      resumeScreen.current = null;
      setScreen(target);
      // Always open at peek (the backdrop is part of the affordance) — except
      // straight back into an interrupted form, which is full screen.
      const startFull = target === "bug" || target === "feature";
      sheetSnap.current = 0;
      growAt.current = startFull ? 1 : 0;
      setAtFull(startFull);
      grow.setValue(startFull ? 1 : 0);
      setVisible(true);
      if (reducedMotion.current) {
        slide.setValue(0);
        fade.setValue(0);
        Animated.timing(fade, { toValue: 1, duration: 180, useNativeDriver: false }).start();
        return;
      }
      fade.setValue(1);
      slide.setValue(offscreen);
      Animated.timing(slide, {
        toValue: 0,
        duration: 300,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: false,
      }).start();
    }, [fade, grow, offscreen, reducedMotion, slide]);

    /** Animate the sheet away, then unmount the Modal. `vy` (px/ms) carries a
     *  release fling into the slide-out. Nothing typed is lost: an edited
     *  form's draft is kept and reopening lands back in it. */
    const dismiss = useCallback(
      (vy = 0) => {
        // Not shown (a host's defensive `ref.close()`): nothing to animate, and
        // it must not clobber the resume point a real dismissal recorded.
        if (dismissing.current || !visibleRef.current) return;
        dismissing.current = true;
        const gen = ++presentGen.current;
        const form = activeFormRef.current;
        resumeScreen.current = form && form.isDirty() ? FORM_SCREEN[form.kind] : null;
        Keyboard.dismiss();
        const done = ({ finished }: { finished: boolean }) => {
          if (!finished || gen !== presentGen.current) return;
          dismissing.current = false;
          setVisible(false);
        };
        if (reducedMotion.current) {
          Animated.timing(fade, { toValue: 0, duration: 160, useNativeDriver: false }).start(done);
          return;
        }
        slide.stopAnimation((at) => {
          Animated.timing(slide, {
            toValue: offscreen,
            duration: dismissDuration(Math.max(offscreen - at, 0), vy),
            easing: Easing.out(Easing.quad),
            useNativeDriver: false,
          }).start(done);
        });
      },
      [fade, offscreen, reducedMotion, slide],
    );
    const close = useCallback(() => dismiss(0), [dismiss]);
    useImperativeHandle(ref, () => ({ open, close }), [open, close]);
    useShakeToOpen(open, props.shake);

    // Android hardware back (and iOS's Modal request): pop one level first —
    // the form, then any drill-in — and close the sheet only from the top.
    const onRequestClose = useCallback(() => {
      if (backRef.current?.()) return;
      close();
    }, [close]);

    // ── gestures ─────────────────────────────────────────────────────────────
    // One drag model, two zones: the grab handle + header always drag the
    // sheet; the content drags it only while scrolled to its top (and never in
    // a form — there a downward drag is scrolling / selecting / dismissing the
    // keyboard). In a form, dragging down shrinks it back towards the sheet and
    // a release past halfway leaves the form (draft kept).
    // Where the drag picked the sheet up — the LIVE grow value, so grabbing a
    // sheet mid-spring continues from where it is rather than jumping.
    const dragFrom = useRef(0);
    const onGrant = useCallback(() => {
      dragFrom.current = growAt.current;
      grow.stopAnimation((at) => {
        dragFrom.current = at;
      });
      slide.stopAnimation();
    }, [grow, slide]);
    const onMove = useCallback(
      (g: PanResponderGestureState) => {
        const f = dragFrame(dragFrom.current, g.dy, { canDismiss: !formModeRef.current });
        grow.setValue(f.grow);
        slide.setValue(f.slide);
      },
      [grow, slide],
    );
    const onRelease = useCallback(
      (g: PanResponderGestureState) => {
        const inForm = formModeRef.current;
        const r = releaseTarget(dragFrom.current, g.dy, g.vy, { canDismiss: !inForm });
        if (r.action === "dismiss") {
          dismiss(g.vy);
          return;
        }
        springSlideHome();
        if (inForm) {
          // Leaving the form re-sizes the sheet via the activeForm effect.
          if (r.to === 0 && backRef.current?.()) return;
          settle(1);
          return;
        }
        sheetSnap.current = r.to;
        settle(r.to);
      },
      [dismiss, settle, springSlideHome],
    );
    const onTerminate = useCallback(() => {
      springSlideHome();
      settle(growAt.current);
    }, [settle, springSlideHome]);

    const headerPan = useMemo(
      () =>
        PanResponder.create({
          // Taps on header controls (Back, ✕, the handle) go to them; a touch
          // on bare header chrome starts a drag here.
          // (Never while the slide-out runs: grabbing it would stop the
          // animation whose completion unmounts the Modal.)
          onStartShouldSetPanResponder: () => !dismissing.current,
          // A vertical drag that STARTED on a control is taken over from it.
          onMoveShouldSetPanResponder: (_e, g) =>
            !dismissing.current && isVerticalDrag(g.dx, g.dy),
          onPanResponderTerminationRequest: () => false,
          onPanResponderGrant: onGrant,
          onPanResponderMove: (_e, g) => onMove(g),
          onPanResponderRelease: (_e, g) => onRelease(g),
          onPanResponderTerminate: onTerminate,
        }),
      [onGrant, onMove, onRelease, onTerminate],
    );
    const contentPan = useMemo(
      () =>
        PanResponder.create({
          // Capture phase: decide BEFORE the ScrollView / a row / an input
          // keeps the gesture — but only when the content is at its top.
          onMoveShouldSetPanResponderCapture: (_e, g) =>
            !dismissing.current &&
            !formModeRef.current &&
            contentShouldDrag({
              dx: g.dx,
              dy: g.dy,
              from: growAt.current,
              canPullDown: scrollRegistry.canPullDown(),
              canPullUp: scrollRegistry.canPullUp(),
            }),
          onPanResponderTerminationRequest: () => false,
          onPanResponderGrant: onGrant,
          onPanResponderMove: (_e, g) => onMove(g),
          onPanResponderRelease: (_e, g) => onRelease(g),
          onPanResponderTerminate: onTerminate,
        }),
      [onGrant, onMove, onRelease, onTerminate, scrollRegistry],
    );

    const toggleSnap = useCallback(() => {
      const to = growAt.current === 1 ? 0 : 1;
      sheetSnap.current = to;
      settle(to);
    }, [settle]);

    const config: DevtoolsConfig = useMemo(
      () => ({
        scheme: props.scheme,
        clientKey: props.clientKey,
        projectId: props.projectId,
        edgeBaseUrl: props.edgeBaseUrl,
        adminBaseUrl: props.adminBaseUrl,
      }),
      [props.scheme, props.clientKey, props.projectId, props.edgeBaseUrl, props.adminBaseUrl],
    );

    // Screen capture for the report forms: the shot must show the APP, not
    // this sheet — hide the overlay via style (state survives; toggling the
    // Modal's `visible` would unmount the form mid-edit), wait a beat for the
    // keyboard + the hide to commit, shoot, restore.
    const [capturing, setCapturing] = useState(false);
    const screenCapture = useMemo<ScreenCapture>(
      () => ({
        available: canCaptureScreen(),
        capture: async () => {
          if (!canCaptureScreen()) return null;
          Keyboard.dismiss();
          setCapturing(true);
          await new Promise((resolve) => setTimeout(resolve, 400));
          try {
            return await captureScreenShot();
          } catch {
            return null;
          } finally {
            setCapturing(false);
          }
        },
      }),
      [],
    );

    const backdropOpacity = useMemo(
      () =>
        Animated.multiply(
          fade,
          slide.interpolate({
            inputRange: [0, offscreen],
            outputRange: [1, 0],
            extrapolate: "clamp",
          }),
        ),
      [fade, offscreen, slide],
    );
    // At full (and so in a form) the sheet covers the backdrop; keep it out of
    // the accessibility tree then rather than leave an unreachable "Close".
    const backdropReachable = !atFull && !formMode;

    const grabber = (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={atFull ? "Collapse the inspector" : "Expand the inspector"}
        accessibilityHint="Swipe down to close"
        // In a form the handle is a drag target only — the header's Back is
        // the explicit control there.
        disabled={formMode}
        accessibilityElementsHidden={formMode}
        importantForAccessibility={formMode ? "no-hide-descendants" : "auto"}
        onPress={toggleSnap}
        style={styles.handleRow}
      >
        <View style={[styles.handle, { backgroundColor: theme.border }]} />
      </Pressable>
    );

    return (
      <ThemeContext.Provider value={theme}>
        <ScreenCaptureContext.Provider value={screenCapture}>
          <FormHostContext.Provider value={formHost}>
            <SheetScrollContext.Provider value={scrollRegistry}>
              <Modal
                visible={visible}
                animationType="none"
                transparent
                onRequestClose={onRequestClose}
              >
                <View style={[styles.root, capturing && styles.captureHidden]}>
                  <Animated.View
                    pointerEvents="none"
                    style={[StyleSheet.absoluteFill, { backgroundColor: BACKDROP, opacity: backdropOpacity }]}
                  />
                  {/* Tap outside the sheet to dismiss. Full-bleed behind the
                      sheet, so the sheet's own touches never reach it. */}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Close"
                    accessibilityHint="Closes the inspector"
                    accessibilityElementsHidden={!backdropReachable}
                    importantForAccessibility={backdropReachable ? "yes" : "no-hide-descendants"}
                    onPress={close}
                    style={StyleSheet.absoluteFill}
                  />
                  {/* Lift the sheet above the keyboard so inputs stay visible. */}
                  <KeyboardAvoidingView
                    behavior={Platform.OS === "ios" ? "padding" : "height"}
                    pointerEvents="box-none"
                    style={styles.avoider}
                  >
                    <Animated.View
                      // iOS: the two-finger "scrub" escape gesture pops a level.
                      onAccessibilityEscape={onRequestClose}
                      accessibilityViewIsModal
                      style={[
                        styles.sheet,
                        {
                          backgroundColor: theme.bg,
                          borderColor: theme.border,
                          opacity: fade,
                          // Peek is content-sized between the two bounds; at
                          // full both collapse onto 100%, so even a short form
                          // fills the screen.
                          minHeight: grow.interpolate({
                            inputRange: [0, 1],
                            outputRange: [PEEK_MIN, FULL],
                          }),
                          maxHeight: grow.interpolate({
                            inputRange: [0, 1],
                            outputRange: [PEEK_MAX, FULL],
                          }),
                          borderTopLeftRadius: grow.interpolate({
                            inputRange: [0, 1],
                            outputRange: [16, 0],
                          }),
                          borderTopRightRadius: grow.interpolate({
                            inputRange: [0, 1],
                            outputRange: [16, 0],
                          }),
                          // Full screen means the sheet owns the status-bar strip too.
                          paddingTop: grow.interpolate({
                            inputRange: [0, 1],
                            outputRange: [0, insets.top],
                          }),
                          // Keeps the bottom-most action (Connect / Submit /
                          // Cancel) clear of the home indicator — react-native's
                          // SafeAreaView measures zero inside a Modal, which is
                          // what clipped it. With the keyboard up that strip is
                          // under the keyboard, so the padding goes.
                          paddingBottom: keyboardUp ? 8 : Math.max(insets.bottom, 8),
                          transform: [{ translateY: slide }],
                        },
                      ]}
                    >
                      <Sheet
                        config={config}
                        screen={screen}
                        setScreen={setScreen}
                        close={close}
                        bugContext={props.bugContext}
                        grabber={grabber}
                        headerPan={headerPan.panHandlers}
                        contentPan={contentPan.panHandlers}
                        backRef={backRef}
                      />
                    </Animated.View>
                  </KeyboardAvoidingView>
                </View>
              </Modal>
            </SheetScrollContext.Provider>
          </FormHostContext.Provider>
        </ScreenCaptureContext.Provider>
      </ThemeContext.Provider>
    );
  },
);

function Sheet(props: {
  config: DevtoolsConfig;
  screen: Screen;
  setScreen: (s: Screen) => void;
  close: () => void;
  bugContext?: Record<string, unknown>;
  /** The grab handle, rendered at the top of the header drag zone. */
  grabber: ReactNode;
  /** Drag handlers for the handle + header (always drag the sheet). */
  headerPan: GestureResponderHandlers;
  /** Drag handlers for the content (drag the sheet only when scrolled to top). */
  contentPan: GestureResponderHandlers;
  /** Receives this sheet's one-level Back, for hardware back / swipe-to-leave. */
  backRef: { current: (() => boolean) | null };
}): ReactNode {
  const t = useTheme();
  const auth = useDevtoolsAuth(props.config);
  const capabilities = useDevtoolsCapabilities();
  const project = useProject(auth.client);
  const bridge = useEngineBridge();
  const { screen, setScreen } = props;
  // Two sections drill a second level: a Configs row opens the full-page nested
  // viewer; an Experiments row opens the full-page detail screen.
  const [editorConfig, setEditorConfig] = useState<ConfigRecord | null>(null);
  const [detailExperiment, setDetailExperiment] = useState<ExperimentRecord | null>(null);
  // A section panel with its own internal drill-in (Feedback: list → detail)
  // hands the header a Back handler + title via SheetNav, so the header's single
  // ‹ Back drives it — no per-panel back button.
  const [sectionBack, setSectionBack] = useState<(() => void) | null>(null);
  const [sectionTitle, setSectionTitle] = useState<string | null>(null);
  const nav = useMemo<SheetNav>(
    () => ({
      // Wrap in a thunk: a bare `setSectionBack(fn)` would treat `fn` as a
      // state updater and call it immediately.
      setBack: (handler) => setSectionBack(() => handler),
      setTitle: (title) => setSectionTitle(title),
    }),
    [],
  );

  // Opening a section (or the overrides screen) from anywhere clears any stale
  // drill-in target so it lands on its own list, not a previously-open sub-screen.
  const openSection = (key: Screen) => {
    setEditorConfig(null);
    setDetailExperiment(null);
    setSectionBack(null);
    setSectionTitle(null);
    setScreen(key);
  };

  // Count of active engine overrides (forced flags/configs/experiment variants)
  // — drives the header's overrides pill + highlight. Live: the bridge re-reads
  // on every override change (useEngineBridge bumps a generation).
  const overrides = bridge ? bridge.getOverrides() : null;
  const overrideCount = overrides
    ? Object.keys(overrides.flags).length +
      Object.keys(overrides.configs).length +
      Object.keys(overrides.experiments).length
    : 0;

  // The public bug button renders ONLY when the project opted in (surfaced via
  // /sdk/evaluate). A logged-in session can always file (authed path).
  const canFileBug =
    auth.session !== null || (capabilities?.allowPublicTickets === true && !!props.config.clientKey);

  // Module-gated sections (hidden, not greyed — same as the web overlay). Until
  // the project record lands, show everything rather than flash-hide rows.
  const modules = project.data?.modules ?? null;
  const sections = SECTIONS.filter((s) => modules === null || modules[s.module]);
  // Logged-in nav is a drill-in: `screen === "home"` shows the section menu; a
  // section key shows that panel. A sub-screen (a section, or the bug/feature
  // forms) swaps the header brand for a ‹ Back that returns to home/menu.
  const activeSection = sections.find((s) => s.key === screen) ?? null;
  // A drill-in sub-screen (config viewer / experiment detail) is a level below
  // its section: its Back returns to that section's list, not to the menu.
  const subTitle = editorConfig
    ? editorConfig.name
    : detailExperiment
      ? detailExperiment.name
      : screen === "bug"
        ? "Report a bug"
        : screen === "feature"
          ? "Request a feature"
          : screen === "overrides"
            ? "Active overrides"
            : (sectionTitle ?? activeSection?.label ?? null);
  const goBack = () => {
    if (editorConfig) setEditorConfig(null);
    else if (detailExperiment) setDetailExperiment(null);
    else if (sectionBack) sectionBack();
    else setScreen("home");
  };
  // Publish a one-level Back for the root (hardware back, swipe-to-leave a
  // form): it pops exactly what the header's ‹ Back would, and is null at the
  // top level so the root closes the sheet instead.
  const canGoBack = subTitle !== null;
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  const { backRef } = props;
  useLayoutEffect(() => {
    backRef.current = canGoBack
      ? () => {
          goBackRef.current();
          return true;
        }
      : null;
  }, [backRef, canGoBack]);
  useEffect(() => () => void (backRef.current = null), [backRef]);
  const menuScroll = useSheetScroll();

  return (
    <SheetNavContext.Provider value={nav}>
      <View style={styles.sheetInner}>
      {/* Drag zone 1: handle + header always drag the sheet. */}
      <View {...props.headerPan}>
      {props.grabber}
      {/* The header highlights (accent underline) while any override is active,
          so it's obvious the app is being driven off its real evaluated state. */}
      <View
        style={[
          styles.header,
          {
            borderBottomColor: overrideCount > 0 ? t.accent : t.border,
            borderBottomWidth: overrideCount > 0 ? 2 : StyleSheet.hairlineWidth,
          },
        ]}
      >
        {subTitle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            onPress={goBack}
            style={styles.headerBack}
          >
            <Text style={[styles.backChevron, { color: t.accent }]}>‹</Text>
            <Text style={[styles.headerTitle, { color: t.fg }]}>{subTitle}</Text>
          </Pressable>
        ) : (
          <View style={styles.headerBrand}>
            <BrandMark size={22} />
            <Text style={[styles.headerTitle, { color: t.fg }]}>
              Shipeasy{" "}
              <Text style={[styles.headerTitleDim, { color: t.fgMuted }]}>Inspector</Text>
            </Text>
          </View>
        )}
        <View style={styles.headerRight}>
          {overrideCount > 0 && screen !== "overrides" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${overrideCount} active overrides`}
              onPress={() => openSection("overrides")}
              style={[styles.overridePill, { backgroundColor: t.accent }]}
            >
              <Text style={[styles.overridePillText, { color: t.accentFg }]}>
                ⚡ {overrideCount}
              </Text>
            </Pressable>
          ) : null}
          {/* Close is ALWAYS here — a logged-in session used to replace it with
              "Log out", leaving no way to dismiss the sheet on iOS (no hardware
              back). Log out now lives at the foot of the section menu. */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            hitSlop={8}
            onPress={props.close}
          >
            <Text style={[styles.closeGlyph, { color: t.fgMuted }]}>✕</Text>
          </Pressable>
        </View>
      </View>
      </View>

      {/* Drag zone 2: the content — a sheet drag only while scrolled to top. */}
      <View style={styles.content} {...props.contentPan}>

      {screen === "bug" ? (
        <View style={styles.panel}>
          <BugForm
            config={props.config}
            client={auth.client}
            context={props.bugContext}
            onDone={() => setScreen("home")}
          />
        </View>
      ) : screen === "feature" ? (
        <View style={styles.panel}>
          <FeatureForm
            config={props.config}
            client={auth.client}
            context={props.bugContext}
            onDone={() => setScreen("home")}
          />
        </View>
      ) : screen === "overrides" ? (
        // App-level (engine bridge), so reachable regardless of devtools login.
        <View style={styles.panel}>
          <OverridesPanel bridge={bridge} />
        </View>
      ) : auth.session && auth.client ? (
        activeSection ? (
          <>
            <View style={styles.panel}>
              {activeSection.key === "user" ? (
                <UserPanel />
              ) : activeSection.key === "configs" ? (
                editorConfig ? (
                  <ConfigViewerScreen config={editorConfig} bridge={bridge} />
                ) : (
                  <ConfigsPanel client={auth.client} onOpen={setEditorConfig} />
                )
              ) : activeSection.key === "experiments" ? (
                detailExperiment ? (
                  <ExperimentDetailScreen
                    experiment={detailExperiment}
                    client={auth.client}
                    bridge={bridge}
                  />
                ) : (
                  <ExperimentsPanel client={auth.client} onOpen={setDetailExperiment} />
                )
              ) : activeSection.key === "feedback" ? (
                <FeedbackPanel
                  client={auth.client}
                  config={props.config}
                  bugContext={props.bugContext}
                />
              ) : activeSection.key === "i18n" ? (
                <I18nPanel client={auth.client} />
              ) : activeSection.key === "events" ? (
                <EventsPanel />
              ) : (
                <GatesPanel client={auth.client} />
              )}
            </View>
          </>
        ) : (
          <ScrollView contentContainerStyle={styles.menu} {...menuScroll}>
            {sections.map((s) => (
              <SectionRow
                key={s.key}
                icon={s.icon}
                label={s.label}
                onPress={() => openSection(s.key)}
              />
            ))}
            <SectionRow
              icon="bug"
              label="Report a bug"
              tone="accent"
              onPress={() => setScreen("bug")}
            />
            <SectionRow
              icon="feature"
              label="Request a feature"
              onPress={() => setScreen("feature")}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Log out"
              onPress={() => void auth.logout()}
              style={({ pressed }) => [styles.menuLogout, { opacity: pressed ? 0.7 : 1 }]}
            >
              <Text style={[styles.menuLogoutText, { color: t.fgMuted }]}>Log out</Text>
            </Pressable>
          </ScrollView>
        )
      ) : (
        <HomeScreen
          onConnect={() => void auth.login()}
          connecting={auth.loggingIn || auth.restoring}
          error={auth.error}
          canReport={canFileBug}
          onReportBug={() => setScreen("bug")}
          onRequestFeature={() => setScreen("feature")}
        />
      )}
      </View>
      </View>
    </SheetNavContext.Provider>
  );
}

// ── logged-out home ───────────────────────────────────────────────────────────

/** The Shipeasy brand mark, drawn with plain Views (no SVG/image deps): the
 *  rounded accent tile with the inset app square — same geometry as logo.svg.
 *  `size` scales the whole mark (default 46; the header uses a compact 22). */
function BrandMark(props: { size?: number }): ReactNode {
  const t = useTheme();
  const size = props.size ?? 46;
  const inner = Math.round(size * 0.56);
  return (
    <View
      style={[
        styles.brandMark,
        {
          backgroundColor: t.accent,
          borderRadius: Math.round(size * 0.26),
          height: size,
          width: size,
        },
      ]}
    >
      <View
        style={{
          backgroundColor: t.bg,
          borderRadius: Math.round(inner * 0.27),
          height: inner,
          width: inner,
        }}
      />
    </View>
  );
}

/** A big-tap row in the logged-in section menu (the drill-in nav). `tone:
 *  "accent"` fills the icon badge — used for the "Report a bug" action row. */
function SectionRow(props: {
  icon: DevtoolsIconName;
  label: string;
  onPress: () => void;
  tone?: "accent";
}): ReactNode {
  const t = useTheme();
  const accent = props.tone === "accent";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.sectionRow,
        {
          backgroundColor: t.surface,
          borderColor: t.border,
          borderRadius: t.radius,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
    >
      <View
        style={[styles.sectionGlyphWrap, { backgroundColor: accent ? t.accent : t.accentSoft }]}
      >
        <Icon name={props.icon} size={18} color={accent ? t.accentFg : t.accent} />
      </View>
      <Text style={[styles.sectionLabel, { color: t.fg }]}>{props.label}</Text>
      <Text style={[styles.sectionChevron, { color: t.fgMuted }]}>›</Text>
    </Pressable>
  );
}

function ActionCard(props: {
  glyph: string;
  title: string;
  sub: string;
  onPress: () => void;
}): ReactNode {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.title}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.actionCard,
        {
          backgroundColor: t.surface,
          borderColor: t.border,
          borderRadius: t.radius,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
    >
      <View style={[styles.actionGlyphWrap, { backgroundColor: t.accentSoft }]}>
        <Text style={[styles.actionGlyph, { color: t.accent }]}>{props.glyph}</Text>
      </View>
      <View style={styles.actionCopy}>
        <Text style={[styles.actionTitle, { color: t.fg }]}>{props.title}</Text>
        <Text style={[styles.actionSub, { color: t.fgMuted }]} numberOfLines={2}>
          {props.sub}
        </Text>
      </View>
      <Text style={[styles.actionChevron, { color: t.fgMuted }]}>›</Text>
    </Pressable>
  );
}

/** The logged-out landing: brand, the public report actions (shown when the
 *  project opted into public tickets), and Connect pinned to the bottom.
 *  Exported for design surfaces; the sheet wires it to live auth state. */
export function HomeScreen(props: {
  onConnect: () => void;
  connecting?: boolean;
  error?: string | null;
  /** Public reporting available (project opt-in + client key). */
  canReport: boolean;
  onReportBug: () => void;
  onRequestFeature: () => void;
}): ReactNode {
  const t = useTheme();
  return (
    <View style={styles.home}>
      <View style={styles.homeBrand}>
        <BrandMark />
        <Title style={styles.homeWordmark}>Shipeasy</Title>
        <Muted style={styles.homeTagline}>
          The toolbox behind this app — flags, experiments and feedback
        </Muted>
      </View>

      {props.canReport ? (
        <View style={styles.homeActions}>
          <ActionCard
            glyph="!"
            title="Report a bug"
            sub="Something broken? Send it straight to the team"
            onPress={props.onReportBug}
          />
          <ActionCard
            glyph="+"
            title="Request a feature"
            sub="Tell the team what this app is missing"
            onPress={props.onRequestFeature}
          />
        </View>
      ) : null}

      <View style={styles.homeSpacer} />

      {props.error ? (
        <Text style={[styles.loginError, { color: t.danger }]}>{props.error}</Text>
      ) : null}
      <Button
        title="Connect to Shipeasy"
        onPress={props.onConnect}
        loading={props.connecting === true}
      />
      <Muted style={styles.homeConnectHint}>
        Team members: log in to inspect gates, configs, experiments and live events
      </Muted>
    </View>
  );
}

const styles = StyleSheet.create({
  actionCard: {
    alignItems: "center",
    borderWidth: 1,
    flexDirection: "row",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  actionChevron: { fontSize: 22, fontWeight: "400", marginTop: -2 },
  actionCopy: { flex: 1, gap: 2 },
  actionGlyph: { fontSize: 16, fontWeight: "800" },
  actionGlyphWrap: {
    alignItems: "center",
    borderRadius: 10,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  actionSub: { fontSize: 12, lineHeight: 16 },
  actionTitle: { fontSize: 15, fontWeight: "600" },
  backChevron: { fontSize: 24, fontWeight: "500", marginTop: -2 },
  avoider: { flex: 1, justifyContent: "flex-end" },
  brandMark: { alignItems: "center", justifyContent: "center" },
  // Invisible but mounted — captureScreen must shoot the app, and toggling the
  // Modal instead would unmount the form state.
  captureHidden: { opacity: 0 },
  closeGlyph: { fontSize: 18, padding: 4 },
  content: { flex: 1 },
  // Generous vertical padding: this row is the drag target, not just decoration.
  handle: { borderRadius: 999, height: 4, width: 40 },
  handleRow: { alignItems: "center", paddingBottom: 6, paddingTop: 10 },
  header: {
    alignItems: "center",
    borderBottomWidth: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  headerBack: { alignItems: "center", flexDirection: "row", gap: 3, marginLeft: -4 },
  headerBrand: { alignItems: "center", flexDirection: "row", gap: 8 },
  headerRight: { alignItems: "center", flexDirection: "row", gap: 10 },
  headerTitle: { fontSize: 15, fontWeight: "700", letterSpacing: -0.2 },
  headerTitleDim: { fontWeight: "500" },
  overridePill: { borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 },
  overridePillText: { fontSize: 12, fontVariant: ["tabular-nums"], fontWeight: "800" },
  home: { flex: 1, gap: 10, padding: 20, paddingBottom: 16 },
  homeActions: { gap: 10, marginTop: 6 },
  homeBrand: { alignItems: "center", gap: 8, paddingBottom: 10, paddingTop: 18 },
  homeConnectHint: { fontSize: 11.5, paddingHorizontal: 20, textAlign: "center" },
  homeSpacer: { flex: 1, minHeight: 8 },
  homeTagline: { paddingHorizontal: 24, textAlign: "center" },
  homeWordmark: { fontSize: 20, letterSpacing: -0.4 },
  loginError: { fontSize: 13, textAlign: "center" },
  menu: { gap: 10, padding: 16, paddingBottom: 24 },
  menuLogout: { alignItems: "center", paddingTop: 6 },
  menuLogoutText: { fontSize: 13, fontWeight: "600" },
  panel: { flex: 1, paddingHorizontal: 16, paddingTop: 10 },
  root: { flex: 1 },
  // Height, top radius, top padding, opacity and offset are animated inline
  // (see the gesture handling above) — only the fixed chrome lives here.
  sheet: { borderWidth: 1, overflow: "hidden" },
  sheetInner: { flex: 1 },
  sectionChevron: { fontSize: 24, fontWeight: "400", marginTop: -2 },
  sectionGlyphWrap: {
    alignItems: "center",
    borderRadius: 10,
    height: 36,
    justifyContent: "center",
    width: 36,
  },
  sectionLabel: { flex: 1, fontSize: 15, fontWeight: "600" },
  sectionRow: {
    alignItems: "center",
    borderWidth: 1,
    flexDirection: "row",
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
