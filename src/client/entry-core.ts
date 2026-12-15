// `@shipeasy/sdk/client/core` — configure once, read through `new Client(user)`,
// and add only the modules you use:
//
//   import { shipeasy, Client } from "@shipeasy/sdk/client/core";
//   import { flagsModule } from "@shipeasy/sdk/client/flags";
//   shipeasy({ clientKey: import.meta.env.VITE_SHIPEASY_CLIENT_KEY, modules: [flagsModule] });

export {
  version,
  Engine,
  Client,
  shipeasy,
  configure,
  configureShipeasy,
  getShipeasyClient,
  notifyMounted,
  loadDevtools,
  attachDevtools,
  isDevtoolsRequested,
  getDevtoolsCapabilities,
  subscribeDevtoolsCapabilities,
  warnMissingModule,
  _resetShipeasyForTests,
  _resetConfigureForTests,
  _resetMissingModuleWarningsForTests,
} from "./core";
export type {
  ClientModule,
  ClientModuleInstance,
  ClientModuleName,
  AttributesFn,
  ConfigureOptions,
  ShipeasyClientConfig,
} from "./core";
export { FLAG_REASONS } from "./types";
export type {
  User,
  ExperimentResult,
  GetExperimentOptions,
  FlagReason,
  FlagDetail,
  GetConfigOptions,
  Assignment,
  AutoCollectGroups,
  EngineEnv,
  AnonymousStore,
  EngineOptions,
  ShipeasySdkBridge,
  BootstrapPayload,
} from "./types";
export type { DevtoolsCapabilities } from "../devtools-contract/capabilities";
export { LOG_LEVELS } from "../logger";
export type { LogLevel } from "../logger";
