/**
 * Compose's variable syntax, as `docker compose config` applies it. Only
 * `$${NAME}` used to be un-escaped: `$$(pwd)` and `$$NAME` reached the
 * container with both dollars, which a shell reads as its process id.
 */
import { idSchema } from "@otterdeploy/shared/id";
import { describe, expect, it } from "vite-plus/test";

import { parseCompose } from "../../../stack/compose";
import {
  collectFileVarRefs,
  collectVarRefs,
  interpolate,
  interpolateFile,
  interpolateKnown,
  varNamesIn,
} from "../env";
import { toServiceFields } from "../reconcile-map";

const vars = { HOST: "db.internal", EMPTY: "", TAG: "2.1" };

describe("a doubled dollar is a literal one", () => {
  it.each([
    ["$$(pwd)", "$(pwd)"],
    ["$$HOST", "$HOST"],
    ["$${HOST}", "${HOST}"],
    ["$$", "$"],
    ["$$$$", "$$"],
    ["$$$HOST", "$db.internal"],
    ["$$2a$$10$$abc", "$2a$10$abc"],
    ["$${HOST:-x}", "${HOST:-x}"],
  ])("%s", (written, arrives) => {
    expect(interpolate(written, vars)).toBe(arrives);
    expect(interpolateKnown(written, vars)).toBe(arrives);
  });
});

describe("references", () => {
  it.each([
    ["$HOST:5432", "db.internal:5432"],
    ["${HOST}", "db.internal"],
    ["${EMPTY:-default}", "default"],
    ["${EMPTY-default}", ""],
    ["${NOPE-default}", "default"],
    ["${NOPE:-${HOST}/x}", "db.internal/x"],
    ["${NOPE:-{}}", "{}"],
    ["${HOST:?is required}", "db.internal"],
    ["${HOST:+--host ${HOST}}", "--host db.internal"],
    ["${EMPTY:+set}|${EMPTY+set}", "|set"],
  ])("%s", (written, resolved) => {
    expect(interpolate(written, vars)).toBe(resolved);
  });

  it("an unset braced name is blank and reported, a required one too", () => {
    const missing = new Set<string>();
    expect(interpolate("a${ONE}b${TWO:?set it}", vars, missing)).toBe("ab");
    expect([...missing]).toEqual(["ONE", "TWO"]);
  });

  it("an unset bare name stays for the container's shell", () => {
    const missing = new Set<string>();
    const command = "cp $SRC /tmp && echo $?";
    expect(interpolate(command, vars, missing)).toBe(command);
    expect([...missing]).toEqual([]);
  });

  it.each(["${{stack.db.HOST}}", "$5 $(id) $", "${HOST", "${1X}", "${HOST!}"])(
    "%s is plain text",
    (text) => {
      expect(interpolate(text, vars)).toBe(text);
    },
  );

  it("a flagged file keeps the bare names of its own language", () => {
    expect(interpolateFile("proxy_set_header Host $HOST; up ${HOST} $$x", vars)).toBe(
      "proxy_set_header Host $HOST; up db.internal $x",
    );
    expect(collectFileVarRefs("$host ${HOST}").map((ref) => ref.name)).toEqual(["HOST"]);
  });
});

describe("which variables a file asks for", () => {
  const service = { image: null, command: null, entrypoint: null, env: {} };
  const refs = (over: Partial<Parameters<typeof collectVarRefs>[0]["services"][number]>) =>
    collectVarRefs({ services: [{ ...service, ...over }] });

  it("a bare name in an image is required, one in a command is the shell's", () => {
    expect(refs({ image: "app:$TAG", command: ["sh", "-c", "echo $HOME $$X"] })).toEqual([
      { name: "TAG", default: null, bare: false },
      { name: "HOME", default: null, bare: true },
    ]);
  });

  it("a variable inside a default is never required by it", () => {
    expect(refs({ env: { A: "${ONE:-${TWO}}", B: "${THREE:?${FOUR}}" } })).toEqual([
      { name: "ONE", default: "", bare: false },
      { name: "THREE", default: null, bare: false },
      { name: "TWO", default: "", bare: false },
    ]);
  });

  it("every spelling counts when asking what a value is made of", () => {
    expect(varNamesIn("$ONE ${TWO} ${THREE:-$FOUR} $$FIVE").toSorted()).toEqual([
      "FOUR",
      "ONE",
      "THREE",
      "TWO",
    ]);
  });
});

it("reaches entrypoint, command, environment and healthcheck", () => {
  const parsed = parseCompose(`services:
  app:
    image: app:1
    entrypoint: ["sh", "-c", "cd $$(pwd) && exec $$0 $$@"]
    command: ["$$OPENSSL_CMD", "--host=$HOST"]
    environment:
      HASH: $$2a$$10$$abc
    healthcheck:
      test: ["CMD-SHELL", "test $$(id -u) = $$UID"]
`).unwrap();
  const [app] = parsed.services;
  if (!app) throw new Error("no service parsed");
  const { fields, env } = toServiceFields(
    app,
    {
      projectId: idSchema.project.parse("prj_dollar"),
      organizationId: idSchema.organization.parse("org_dollar"),
      stackResourceId: idSchema.resource.parse("res_dollar"),
      placementServerId: null,
      projectSlug: "acme",
      stackName: "acme-app",
      projectVars: vars,
      exposedSeeds: new Map(),
      builtImages: {},
    },
    "app:1",
  );
  expect(fields.entrypoint).toEqual(["sh", "-c", "cd $(pwd) && exec $0 $@"]);
  expect(fields.command).toEqual(["$OPENSSL_CMD", "--host=db.internal"]);
  expect(fields.healthcheckCmd).toEqual(["/bin/sh", "-c", "test $(id -u) = $UID"]);
  expect(env).toMatchObject([{ key: "HASH", value: "$2a$10$abc" }]);
});
