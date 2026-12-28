/**
 * Formatting must never change what a stack deploys, so every case here parses
 * the file before and after and compares the two.
 */
import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { formatComposeFile, readableComposeEntry, readableComposeFile } from "../format";
import { parseCompose } from "../parse";

const read = (text: string): unknown => parse(text, { merge: true });

/** Format, assert the meaning survived, and hand back the text. */
function format(text: string): string {
  const out = formatComposeFile(text);
  if (out.isErr()) throw out.error;
  expect(read(out.value)).toEqual(read(text));
  return out.value;
}

const SCRIPT = [
  "#!/bin/sh",
  "set -eu",
  "",
  "# wait for the database",
  'until pg_isready -h db -U "$${POSTGRES_USER}"; do',
  "\techo 'waiting: db'",
  "  sleep 1",
  "done",
  "",
  ...Array.from({ length: 52 }, (_, i) => `echo "step ${i}: $\${STEP_${i}:-none}" # {${i}}`),
  "exec node server.js",
  "",
].join("\n");

const STACK = {
  volumes: { data: null, cache: {} },
  services: {
    web: {
      healthcheck: { interval: "5s", retries: 3, test: ["CMD", "wget", "-q", "http://localhost"] },
      volumes: ["data:/data"],
      environment: {
        DEBUG: "true",
        VERSION: "1.10",
        ZIP: "0777",
        ANSWER: "yes",
        EMPTY: "",
        PASSTHROUGH: null,
        PASSWORD: "$${LITERAL}-${DB_PASSWORD:?set it}",
        WORKERS: 4,
      },
      ports: ["8080:80", "22:22", "53:53/udp"],
      command: ["node", "server.js"],
      image: "registry.example.com/web:1.0",
    },
    db: { image: "postgres:17", entrypoint: ["/bin/sh", "-c", SCRIPT] },
  },
};

describe("readableComposeFile", () => {
  const out = readableComposeFile(JSON.stringify(STACK));

  it("writes single-line JSON as block YAML that means the same", () => {
    expect(read(out)).toEqual(STACK);
    expect(out).not.toMatch(/^\s*[{[]/m);
    expect(out.split("\n").length).toBeGreaterThan(60);
  });

  it("puts services first and orders each service the way people write one", () => {
    expect(out.startsWith("services:\n  web:\n    image: registry.example.com/web:1.0\n")).toBe(
      true,
    );
    const keys = ["image", "command", "environment", "ports", "volumes", "healthcheck"];
    const web = out.slice(0, out.indexOf("\n  db:"));
    const positions = keys.map((key) => web.indexOf(`\n    ${key}:`));
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    expect(positions).not.toContain(-1);
  });

  it("keeps the order of services and variables", () => {
    expect(
      parseCompose(out)
        .unwrap()
        .services.map((s) => s.name),
    ).toEqual(["web", "db"]);
    expect(out.indexOf("DEBUG:")).toBeLessThan(out.indexOf("ANSWER:"));
  });

  it("quotes ports and strings that would read as something else", () => {
    for (const line of ['- "8080:80"', '- "22:22"', 'DEBUG: "true"', 'VERSION: "1.10"']) {
      expect(out).toContain(line);
    }
    // Strings to a YAML 1.2 reader, not to a 1.1 one.
    expect(out).toContain('ZIP: "0777"');
    expect(out).toContain('ANSWER: "yes"');
    expect(out).toContain("WORKERS: 4\n");
  });

  it("keeps a shell script byte for byte, as a block scalar", () => {
    const db = parseCompose(out)
      .unwrap()
      .services.find((s) => s.name === "db");
    expect(db?.entrypoint).toEqual(["/bin/sh", "-c", SCRIPT]);
    expect(out).toContain("- |\n");
    expect(out).toContain('until pg_isready -h db -U "$${POSTGRES_USER}"; do\n');
    expect(out).toContain("$${LITERAL}-${DB_PASSWORD:?set it}");
  });

  it("is stable: a formatted file is not formatted again", () => {
    expect(readableComposeFile(out)).toBe(out);
    expect(format(out)).toBe(out);
  });

  it("formats a flow-style dump under a block root", () => {
    const dump = `services: ${JSON.stringify(STACK.services)}\n`;
    expect(readableComposeFile(dump)).toContain("\n  web:\n    image: ");
    expect(read(readableComposeFile(dump))).toEqual({ services: STACK.services });
  });

  it.each([
    ["block YAML", "services:\n    web:\n        ports: [ '80:80' ]\n        image: nginx\n"],
    ["a short inline service", "services:\n  web: { image: nginx, restart: always }\n"],
    ["a comment", "# mine\n{services: {web: {image: nginx}}}\n"],
    ["an anchor", "{x: &a {restart: always}, services: {web: {image: nginx, deploy: *a}}}\n"],
    ["invalid YAML", '{"services": {"web": '],
    ["something that is not a mapping", '["{"]'],
  ])("leaves %s alone", (_name, text) => {
    expect(readableComposeFile(text)).toBe(text);
  });
});

describe("formatComposeFile", () => {
  it("keeps comments, and moves them with their key", () => {
    const out = format(
      "# my stack\nvolumes: {data: }\nservices:\n  web:\n    # public\n    ports: [80:80]\n    image: 'nginx' # pinned later\n",
    );
    expect(out.startsWith("# my stack\n")).toBe(true);
    expect(out).toContain("image: 'nginx' # pinned later\n    # public\n    ports:");
    expect(out.indexOf("services:")).toBeLessThan(out.indexOf("volumes:"));
  });

  it("keeps anchors, aliases and merge keys, with the anchor above its use", () => {
    const out = format(
      "x-env: &env\n  TZ: UTC\nx-base: &base\n  restart: always\n  environment: *env\nservices:\n  web:\n    image: nginx\n    <<: *base\n  job:\n    <<: [*base]\n    image: busybox\n",
    );
    expect(out).toContain("&base");
    expect(out).toContain("<<: *base");
    expect(out.indexOf("&env")).toBeLessThan(out.indexOf("*env"));
  });

  it("does not re-order when that would put an alias above its anchor", () => {
    const out = format(
      "services:\n  web:\n    labels: &l\n      a: b\n    image: nginx\n    environment: *l\n",
    );
    expect(out.indexOf("&l")).toBeLessThan(out.indexOf("*l"));
  });

  it("keeps a short inline list and opens up a long one", () => {
    const long = Array.from({ length: 12 }, (_, i) => `"--flag-${i}=on"`).join(", ");
    const out = format(
      `services:\n  web:\n    image: nginx\n    command: [${long}]\n    healthcheck: {test: ["CMD", "true"]}\n`,
    );
    expect(out).toContain('test: ["CMD", "true"]');
    expect(out).toContain('command:\n      - "--flag-0=on"\n');
  });

  it.each([
    ["Windows line endings", "a\r\nb\r\n"],
    ["trailing blank lines", "a\n\n\n"],
    ["no final newline", "a\nb"],
    ["leading spaces", "  a\n b\n"],
    ["a whitespace-only last line", "a\n   "],
    ["trailing spaces", "a  \nb\t\n"],
    ["a document marker", "a\n---\nb\n"],
    ["a control character", "a\u0007\nb"],
  ])("survives a string with %s", (_name, value) => {
    const text = JSON.stringify({
      services: { web: { image: "x", command: ["sh", "-c", value] } },
    });
    expect(read(format(text))).toEqual(read(text));
  });

  it("does not round a large integer", () => {
    const text = '{"services":{"web":{"image":"x","mem_limit":9007199254740993}}}';
    expect(format(text)).toContain("mem_limit: 9007199254740993");
  });

  it("refuses, rather than change the meaning, when the two would differ", () => {
    // A quoted "<<" is an ordinary key; written back it would become a merge.
    const text = '{"services":{"web":{"image":"x","labels":{"<<":"x"}}}}';
    expect(formatComposeFile(text).isErr()).toBe(true);
    expect(readableComposeFile(text)).toBe(text);
  });

  it("reports the line of a syntax error", () => {
    const out = formatComposeFile("services:\n  web:\n    image: nginx\n   ports: []\n");
    expect(out.isErr() && out.error.line).toBe(4);
  });
});

describe("readableComposeEntry", () => {
  it("rewrites the compose file and nothing beside it", () => {
    const compose = JSON.stringify(STACK);
    const config = '{"listen":"0.0.0.0"}';
    const entry = readableComposeEntry(
      compose,
      [
        { path: "compose.yml", content: compose },
        { path: "config.json", content: config, interpolate: true },
      ],
      "compose.yml",
    );
    expect(entry.files[0]?.content).toBe(entry.content);
    expect(entry.content).toContain("services:\n");
    expect(entry.files[1]).toEqual({ path: "config.json", content: config, interpolate: true });
  });
});
