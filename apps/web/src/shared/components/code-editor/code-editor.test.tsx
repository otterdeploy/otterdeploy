import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vite-plus/test";

import { CodeEditor, type CodeEditorProps } from "./code-editor";
import { languageForPath } from "./languages";

/** The frame's class list. The frame is what decides the height; the text is
 *  only ever scrolled inside it. */
function frame(props: Partial<CodeEditorProps> & Pick<CodeEditorProps, "sizing">): string[] {
  const out = renderToStaticMarkup(
    <CodeEditor language="yaml" label="compose.yml" value="services:" {...props} />,
  );
  return (/class="([^"]*)"/.exec(out)?.[1] ?? "").split(" ");
}

const classOfEditor = (sizing: CodeEditorProps["sizing"]) =>
  renderToStaticMarkup(<CodeEditor language="yaml" label="x" value="" sizing={sizing} />)
    .split("cm-theme-none ")[1]
    ?.split('"')[0];

describe("CodeEditor height", () => {
  it("fill: takes the room there is, down to a floor", () => {
    const classes = frame({ sizing: "fill" });
    expect(classes).toEqual(expect.arrayContaining(["flex-1", "h-full", "min-h-60"]));
    // Pinned to the frame, so the number of lines cannot set the height.
    expect(classOfEditor("fill")).toContain("absolute inset-0");
  });

  it("content: grows with the text between a floor and a ceiling", () => {
    const classes = frame({ sizing: "content" });
    expect(classes).toEqual(expect.arrayContaining(["min-h-24", "max-h-96"]));
    expect(classOfEditor("content")).toContain("min-h-0");
  });

  it("clips to the frame in both, so the text scrolls inside it", () => {
    expect(frame({ sizing: "fill" })).toContain("overflow-hidden");
    expect(frame({ sizing: "content" })).toContain("overflow-hidden");
  });

  it("lets a caller move the floor", () => {
    const classes = frame({ sizing: "fill", className: "min-h-96" });
    expect(classes).toContain("min-h-96");
    expect(classes).not.toContain("min-h-60");
  });
});

describe("languageForPath", () => {
  it.each([
    ["compose.yml", "yaml"],
    ["config/app.json", "yaml"],
    ["scripts/init.sh", "shell"],
    ["Dockerfile", "dockerfile"],
    ["web/Dockerfile.dev", "dockerfile"],
    [".env", "dotenv"],
    [".env.example", "dotenv"],
    ["config/nginx.conf", "nginx"],
    ["Caddyfile", "caddyfile"],
    ["README", "text"],
    ["", "text"],
  ])("%s is %s", (path, language) => {
    expect(languageForPath(path)).toBe(language);
  });
});
