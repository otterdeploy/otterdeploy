/**
 * Compose-stack parsing + deploy mapping. A `type: compose` resource carries a
 * raw compose file; this module turns it into the platform's normal shapes.
 * See docs/designs/compose.md.
 */
export { readContainerOptions } from "./container-options";
export { readableComposeEntry, readableComposeFile } from "./format";
export { createComposeHostLabel, resolveComposeKeyAlias } from "./hostname";
export { parseCompose } from "./parse";
export { summarizeCompose } from "./summary";
export { composeSwarmServiceName, durationMs } from "./to-spec";
export type {
  ParsedBuild,
  ParsedCompose,
  ParsedComposeService,
  ParsedEnvFile,
  ParsedHealthcheck,
  ParsedMount,
  ParsedPort,
  ParsedResources,
  ParsedRestart,
} from "./types";
