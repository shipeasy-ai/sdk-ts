// Draft retention for the bug / feature forms, and the channel a mounted form
// uses to tell the sheet "present me full screen".
//
// Why drafts instead of a "discard changes?" prompt on every dismissal: the
// inspector is dismissed by a backdrop tap, a swipe, ✕, a hardware back or the
// app calling `ref.close()` — most of them easy to do by accident, none of them
// a statement that the typed report is worthless. So no dismissal loses
// anything: the unsent draft (text + attached screenshot) is kept for the
// session and restored when the form is reopened — and reopening the inspector
// after it was dismissed mid-form lands straight back in that form. The only
// way to throw a draft away is the explicit Cancel, which asks first when there
// is something to lose. (Mail / Messages / Slack keep drafts the same way.)
//
// The pure pieces (dirty check, store) take no react-native import so they're
// unit-testable.

import { createContext, useContext, useEffect, useRef } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import type { CapturedScreen } from "./expo-adapters";

export type FormKind = "bug" | "feature";

export interface FormDraft {
  values: Record<string, unknown>;
  screenshot: CapturedScreen | null;
}

/** A draft is worth keeping (and worth confirming before discarding) when the
 *  user typed something non-blank or attached a screenshot. */
export function isDraftDirty(draft: FormDraft | null | undefined): boolean {
  if (!draft) return false;
  if (draft.screenshot) return true;
  for (const v of Object.values(draft.values)) {
    if (typeof v === "string" && v.trim().length > 0) return true;
  }
  return false;
}

export interface DraftStore {
  get(kind: FormKind): FormDraft | null;
  /** Stores a dirty draft; a clean one clears the slot instead. */
  set(kind: FormKind, draft: FormDraft): void;
  clear(kind: FormKind): void;
  has(kind: FormKind): boolean;
}

export function createDraftStore(): DraftStore {
  const drafts = new Map<FormKind, FormDraft>();
  return {
    get: (kind) => drafts.get(kind) ?? null,
    set(kind, draft) {
      if (isDraftDirty(draft)) drafts.set(kind, { values: { ...draft.values }, screenshot: draft.screenshot });
      else drafts.delete(kind);
    },
    clear: (kind) => void drafts.delete(kind),
    has: (kind) => drafts.has(kind),
  };
}

/** What a mounted form reports to the sheet while it is being edited. */
export interface ActiveForm {
  kind: FormKind;
  isDirty(): boolean;
}

/** Provided by `<ShipeasyDevtools>`; null when a host renders a form itself, in
 *  which case drafts and full-screen presentation are simply off. */
export interface FormHost {
  drafts: DraftStore;
  /** Called while a form is on screen (not its success state); the return
   *  value unregisters it. The sheet presents full screen while one is active. */
  registerForm(form: ActiveForm): () => void;
}

export const FormHostContext = createContext<FormHost | null>(null);

/** The kept draft to pre-fill a form with — read once, at mount (pass it to
 *  `useBugForm` / `useFeatureForm` as `initialValues` / `initialScreenshot`, so
 *  the form is created already filled). Null outside the sheet. */
export function useKeptDraft(kind: FormKind): FormDraft | null {
  const host = useContext(FormHostContext);
  const initial = useRef<FormDraft | null | undefined>(undefined);
  if (initial.current === undefined) initial.current = host?.drafts.get(kind) ?? null;
  return initial.current;
}

/** Wires a bug / feature form to the sheet: saves its draft on unmount (or
 *  drops it once submitted) and registers the form as active — the sheet goes
 *  full screen — while it is being edited. */
export function useFormDraft<T extends FieldValues, TTransformed>(
  kind: FormKind,
  state: {
    form: UseFormReturn<T, unknown, TTransformed>;
    screenshot: CapturedScreen | null;
    result: unknown;
    reset(): void;
  },
): { isDirty(): boolean; discard(): void } {
  const host = useContext(FormHostContext);
  const latest = useRef(state);
  latest.current = state;

  const snapshot = (): FormDraft => ({
    values: latest.current.form.getValues() as Record<string, unknown>,
    screenshot: latest.current.screenshot,
  });

  // Save on unmount — Back, ✕, backdrop, swipe and hardware back all unmount
  // the form, and none of them should cost the user what they typed.
  useEffect(() => {
    if (!host) return;
    return () => {
      if (latest.current.result) host.drafts.clear(kind);
      else host.drafts.set(kind, snapshot());
    };
    // Deps deliberately omit `state`: this is unmount-only (refs carry it).
  }, [host, kind]);

  const editing = !state.result;
  useEffect(() => {
    if (!host || !editing) return;
    return host.registerForm({ kind, isDirty: () => isDraftDirty(snapshot()) });
    // `snapshot` reads refs, so it needs no dep.
  }, [host, kind, editing]);

  return {
    isDirty: () => isDraftDirty(snapshot()),
    discard: () => {
      host?.drafts.clear(kind);
      latest.current.reset();
    },
  };
}
