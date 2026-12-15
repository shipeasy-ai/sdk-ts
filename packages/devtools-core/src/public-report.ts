// Public ticket intake (POST {edge}/cli/report, client key). The implementation
// lives in `@shipeasy/sdk/devtools-contract` — the SDK's client bug-reports
// module is built on the same code — and is re-exported here so overlays keep
// importing `@shipeasy/devtools-core/public-report`.

export {
  PublicTicketsDisabled,
  submitPublicBug,
  submitPublicFeature,
} from "@shipeasy/sdk/devtools-contract";
export type {
  PublicBugInput,
  PublicBugResult,
  PublicFeatureInput,
  ReporterUser,
  SubmitPublicBugOptions,
} from "@shipeasy/sdk/devtools-contract";
