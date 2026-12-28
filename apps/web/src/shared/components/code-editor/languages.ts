/** Which grammar a file is highlighted with, and how to tell from its name. */
import type { Extension } from "@codemirror/state";

import { yaml } from "@codemirror/lang-yaml";
import { StreamLanguage } from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";

import { caddyfile } from "./caddyfile-language";

export type CodeLanguage =
  | "yaml"
  | "dotenv"
  | "caddyfile"
  | "dockerfile"
  | "nginx"
  | "shell"
  | "toml"
  | "text";

export const LANGUAGE_EXTENSION: Record<CodeLanguage, Extension> = {
  yaml: yaml(),
  dotenv: StreamLanguage.define(properties),
  caddyfile: StreamLanguage.define(caddyfile),
  dockerfile: StreamLanguage.define(dockerFile),
  nginx: StreamLanguage.define(nginx),
  shell: StreamLanguage.define(shell),
  toml: StreamLanguage.define(toml),
  text: [],
};

const BY_EXTENSION: Record<string, CodeLanguage> = {
  yml: "yaml",
  yaml: "yaml",
  // YAML is a superset of JSON, so its grammar colours one correctly.
  json: "yaml",
  sh: "shell",
  bash: "shell",
  toml: "toml",
  ini: "dotenv",
  properties: "dotenv",
  env: "dotenv",
};

export function languageForPath(path: string): CodeLanguage {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) {
    return "dockerfile";
  }
  if (name === "caddyfile") return "caddyfile";
  if (name.startsWith("nginx") && name.endsWith(".conf")) return "nginx";
  // `.env`, `.env.example`
  if (name.startsWith(".env")) return "dotenv";
  return BY_EXTENSION[name.split(".").at(-1) ?? ""] ?? "text";
}
