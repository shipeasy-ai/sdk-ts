// Feature-request form — react-hook-form over the generated zod schema. Two
// submit paths (mirroring the bug form): logged in → the full authed
// createFeatureRequest; logged out → the public /cli/report intake
// (`type: "feature"`, client key).

import { StyleSheet, Text, View } from "react-native";
import type { ReactNode } from "react";
import type { DevtoolsClient } from "@shipeasy/devtools-core/api";
import { useFeatureForm, useIdentityEmail } from "./hooks";
import type { DevtoolsConfig } from "./hooks";
import { ControlledField, ScreenshotAttach, cancelWithConfirm } from "./bug-form";
import { CreateSuccess } from "./create-success";
import { useFormDraft, useKeptDraft } from "./form-draft";
import { Button, FormScrollView, Muted, useTheme } from "./ui";

export function FeatureForm(props: {
  config: DevtoolsConfig;
  client: DevtoolsClient | null;
  context?: Record<string, unknown>;
  onDone: () => void;
}): ReactNode {
  const t = useTheme();
  const identityEmail = useIdentityEmail();
  // A draft kept from an earlier, interrupted visit pre-fills the form.
  const kept = useKeptDraft("feature");
  const { form, ...state } = useFeatureForm({
    config: props.config,
    client: props.client,
    context: props.context,
    initialValues: kept?.values,
    initialScreenshot: kept?.screenshot,
  });
  const draft = useFormDraft("feature", { form, ...state });
  const cancel = cancelWithConfirm("feature", draft, props.onDone);

  if (state.result) {
    return (
      <CreateSuccess
        kind="feature"
        authed={props.client !== null}
        number={state.result.number}
        deduped={state.result.deduped}
        onDone={props.onDone}
        onAnother={state.reset}
      />
    );
  }

  return (
    <FormScrollView contentContainerStyle={styles.form}>
      {/* No heading — the sheet header already names this screen. */}
      <Muted style={styles.blurb}>What's missing, and the workflow it would unblock</Muted>
      <ControlledField
        control={form.control}
        name="title"
        label="Title"
        placeholder="One-line summary"
      />
      <ControlledField
        control={form.control}
        name="description"
        label="What should it do?"
        labelHint="optional"
        placeholder="Describe the feature"
        multiline
      />
      <ControlledField
        control={form.control}
        name="useCase"
        label="Why do you need it?"
        labelHint="optional"
        placeholder="The workflow it unblocks"
        multiline
      />
      {identityEmail ? (
        <View
          style={[
            styles.identityRow,
            { backgroundColor: t.surface, borderColor: t.border, borderRadius: t.radius },
          ]}
        >
          <View style={[styles.identityDot, { backgroundColor: t.ok }]} />
          <Muted style={styles.identityText} numberOfLines={1}>
            Follow-ups go to {identityEmail}
          </Muted>
        </View>
      ) : (
        <ControlledField
          control={form.control}
          name="reporterEmail"
          label="Your email"
          labelHint="optional"
          placeholder="you@example.com"
          hint="Only used to follow up on this request"
          autoCapitalize="none"
          keyboardType="email-address"
        />
      )}
      <ScreenshotAttach
        screenshot={state.screenshot}
        onChange={state.setScreenshot}
        enabled={props.client !== null}
      />
      {state.submitError ? (
        <View style={[styles.submitError, { backgroundColor: t.surface, borderColor: t.danger, borderRadius: t.radius }]}>
          <Text style={[styles.submitErrorText, { color: t.danger }]}>{state.submitError}</Text>
        </View>
      ) : null}
      <Button
        title="Submit feature request"
        onPress={() => void state.submit()}
        loading={state.submitting}
        disabled={state.publicDisabled}
      />
      <Button title="Cancel" variant="ghost" onPress={cancel} style={styles.cancel} />
    </FormScrollView>
  );
}

const styles = StyleSheet.create({
  blurb: { marginBottom: 18, marginTop: 2 },
  cancel: { marginTop: 6 },
  form: { paddingBottom: 32, paddingTop: 6 },
  identityDot: { borderRadius: 999, height: 8, width: 8 },
  identityRow: {
    alignItems: "center",
    borderWidth: 1,
    flexDirection: "row",
    gap: 8,
    marginBottom: 16,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  identityText: { flex: 1 },
  submitError: {
    borderWidth: 1,
    marginBottom: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  submitErrorText: { fontSize: 13 },
});
