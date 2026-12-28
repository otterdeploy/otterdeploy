import { expect, it } from "vite-plus/test";

import { planEnvFollow } from "../env-follow-plan";

const row = (key: string, value: string, sealed = false) => ({ key, value, sealed });
const nothing = { set: [], remove: [], kept: [] };

it("what nobody touched follows the file: changed, new and removed", () => {
  expect(
    planEnvFollow({
      base: { LEVEL: "info", OLD: "1", SAME: "x" },
      file: { LEVEL: "debug", NEW: "2", SAME: "x" },
      rows: [row("LEVEL", "info"), row("OLD", "1"), row("SAME", "x")],
    }),
  ).toEqual({
    set: [
      { key: "LEVEL", value: "debug" },
      { key: "NEW", value: "2" },
    ],
    remove: ["OLD"],
    kept: [],
  });
});

it("what the operator changed, sealed or deleted stays, and is named", () => {
  expect(
    planEnvFollow({
      base: { MINE: "a", SEALED: "a", DELETED: "a", GONE: "a" },
      file: { MINE: "b", SEALED: "b", DELETED: "b" },
      rows: [row("MINE", "custom"), row("SEALED", "ciphertext", true), row("GONE", "custom")],
    }),
  ).toEqual({ set: [], remove: [], kept: ["MINE", "SEALED", "DELETED", "GONE"] });
});

it("an override is only mentioned when the file changes", () => {
  const same = { base: { A: "1", B: "2" }, file: { A: "1", B: "2" } };
  expect(planEnvFollow({ ...same, rows: [row("A", "custom")] })).toEqual(nothing);
});

it("a value the operator set to the file's new one needs nothing", () => {
  expect(planEnvFollow({ base: { A: "1" }, file: { A: "2" }, rows: [row("A", "2")] })).toEqual(
    nothing,
  );
});

it("the operator's own variables are none of the file's business", () => {
  expect(planEnvFollow({ base: {}, file: {}, rows: [row("EXTRA", "1")] })).toEqual(nothing);
});

it("without a record nothing that differs is taken for untouched", () => {
  expect(
    planEnvFollow({
      base: null,
      file: { A: "2", B: "1", C: "1" },
      rows: [row("A", "1"), row("B", "1")],
    }),
  ).toEqual({ set: [], remove: [], kept: ["A", "C"] });
});
