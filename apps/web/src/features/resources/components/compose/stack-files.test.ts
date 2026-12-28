import { describe, expect, it } from "vite-plus/test";

import {
  composeMissingGrants,
  composeProblem,
  composeWarnings,
  isEdited,
  isOutdated,
  NO_GRANTS,
  savePayload,
  stackFilesOf,
  withSavedFiles,
} from "./stack-files";

const YAML = "services:\n  web:\n    image: nginx\n";
const TREE = [
  { path: "init.sh", content: "echo hi\n" },
  { path: "stack/compose.yaml", content: YAML },
];

describe("stackFilesOf", () => {
  it("names a single-file stack's file and leaves hand-written YAML alone", () => {
    const { files, converted } = stackFilesOf({ composeContent: YAML });
    expect(files).toEqual([{ path: "compose.yml", saved: YAML, isCompose: true }]);
    expect(converted).toBe(false);
  });

  it("shows JSON as YAML and says so", () => {
    const { files, converted } = stackFilesOf({
      composeContent: '{"services":{"web":{"image":"nginx"}}}',
    });
    expect(files[0]?.saved).toBe(YAML);
    expect(converted).toBe(true);
  });

  it("lists every file, the compose file first", () => {
    const { files } = stackFilesOf({
      composeContent: YAML,
      composePath: "stack/compose.yaml",
      files: TREE,
    });
    expect(files.map((f) => f.path)).toEqual(["stack/compose.yaml", "init.sh"]);
  });
});

describe("edits", () => {
  const { files } = stackFilesOf({
    composeContent: YAML,
    composePath: "stack/compose.yaml",
    files: TREE,
  });
  const edits = { "init.sh": { text: "echo bye\n", base: "echo hi\n" } };
  const script = files[1];
  if (!script) throw new Error("expected the script");

  it("sends the compose file and only the other files that changed", () => {
    expect(savePayload(files, {})).toEqual({ composeContent: YAML, files: [] });
    expect(savePayload(files, edits)).toEqual({
      composeContent: YAML,
      files: [{ path: "init.sh", content: "echo bye\n" }],
    });
  });

  it("notices when the saved file moved on under an edit", () => {
    expect(isEdited(script, edits)).toBe(true);
    expect(isOutdated(script, edits)).toBe(false);
    expect(isOutdated({ ...script, saved: "echo other\n" }, edits)).toBe(true);
    // The other save made the same change: nothing is lost by saving.
    expect(isOutdated({ ...script, saved: "echo bye\n" }, edits)).toBe(false);
  });

  it("applies a save to a staged tree, keeping what it did not touch", () => {
    const tree = [
      { path: "compose.yml", content: YAML },
      { path: "app.conf", content: "a", interpolate: true },
      { path: "init.sh", content: "echo hi\n" },
    ];
    expect(
      withSavedFiles(
        { files: tree },
        { composeContent: "new", files: [{ path: "init.sh", content: "bye" }] },
      ),
    ).toEqual([
      { path: "compose.yml", content: "new" },
      { path: "app.conf", content: "a", interpolate: true },
      { path: "init.sh", content: "bye" },
    ]);
  });
});

describe("composeProblem", () => {
  it("passes a valid file", () => {
    expect(composeProblem(YAML)).toBeNull();
  });

  it("gives a syntax error its line, once", () => {
    const problem = composeProblem("services:\n  web:\n    image: nginx\n   ports: []\n");
    expect(problem?.line).toBe(4);
    expect(problem?.message).not.toMatch(/line \d/);
  });

  it("explains a file that parses but cannot deploy", () => {
    expect(composeProblem("services:\n  web:\n    restart: always\n")).toEqual({
      line: null,
      message: 'Service "web" must declare an `image` or a `build`',
    });
  });
});

describe("composeWarnings", () => {
  const SOCKET = `${YAML}    privileged: true
    cap_add: [NET_ADMIN, KILL]
    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]
`;
  const ALL = { dockerSocket: true, capabilities: ["NET_ADMIN"] };

  it("names what the file asks for and does not get", () => {
    expect(composeWarnings(YAML, NO_GRANTS)).toEqual([]);
    expect(composeWarnings(SOCKET, NO_GRANTS)).toEqual([
      'service "web": not supported and ignored: `privileged`',
      expect.stringContaining("`cap_add: NET_ADMIN` is left out"),
      expect.stringContaining("only after an installation administrator"),
    ]);
  });

  it("does not ask for a grant the stack has, and leaves a broken file to composeProblem", () => {
    expect(composeWarnings(SOCKET, ALL)).toHaveLength(1);
    expect(composeWarnings("services: [", NO_GRANTS)).toEqual([]);
  });

  it("says what an administrator could still allow", () => {
    expect(composeMissingGrants(SOCKET, NO_GRANTS)).toEqual(ALL);
    expect(composeMissingGrants(SOCKET, { ...NO_GRANTS, dockerSocket: true })).toEqual({
      ...NO_GRANTS,
      capabilities: ["NET_ADMIN"],
    });
    for (const [text, held] of [
      [SOCKET, ALL],
      [SOCKET, { ...ALL, capabilities: ["ALL"] }],
      [YAML, NO_GRANTS],
      ["services: [", NO_GRANTS],
    ] as const) {
      expect(composeMissingGrants(text, held)).toEqual(NO_GRANTS);
    }
  });
});
