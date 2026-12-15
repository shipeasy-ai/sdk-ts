// `@shipeasy/sdk/server/core` — configure once, read through `new Client(user)`,
// and add only the modules you use:
//
//   import { configure, Client } from "@shipeasy/sdk/server/core";
//   import { flagsModule } from "@shipeasy/sdk/server/flags";
//   configure({ apiKey: process.env.SHIPEASY_SERVER_KEY!, modules: [flagsModule] });

export {
  version,
  Engine,
  Client,
  configure,
  configureForTesting,
  configureForOffline,
  configureShipeasyServer,
  getShipeasyServerClient,
  clearOverrides,
  onChange,
  shipeasy,
  setServerIdentity,
  getBootstrapData,
  getBootstrapTags,
  getDevtoolsData,
  getDevtoolsTag,
  ANON_ID_COOKIE,
  warnMissingModule,
  _resetShipeasyServerForTests,
  _resetConfigureForTests,
  _resetMissingModuleWarningsForTests,
} from "./core";
export type {
  ServerModule,
  ServerModuleInstance,
  ServerModuleName,
  AttributesFn,
  ConfigureOptions,
  ConfigureTestOptions,
  ConfigureOfflineOptions,
  ServerCookieSource,
  ShipeasyServerConfig,
  ShipeasyServerHandle,
  BootstrapEmitOptions,
  DevtoolsEmitOptions,
  ScriptTagSpec,
  BootstrapData,
} from "./core";
export { FLAG_REASONS } from "./types";
export type {
  User,
  IdentityResolver,
  ExperimentResult,
  FlagReason,
  FlagDetail,
  GetConfigOptions,
  UniverseParam,
  UniverseParamSchema,
  StickyEntry,
  StickyBucketStore,
  FlagsBlob,
  ExpsBlob,
  BootstrapPayload,
  Assignment,
  EngineEnv,
  EngineOptions,
} from "./types";
export { LOG_LEVELS } from "../logger";
export type { LogLevel } from "../logger";
export type { OverrideMap } from "../overrides/cookie";
