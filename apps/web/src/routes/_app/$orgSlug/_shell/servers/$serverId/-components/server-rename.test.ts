import { expect, it } from "vite-plus/test";

import { renamedNotice } from "./server-rename";

it("says where else the name changed, and where it could not", () => {
  expect(renamedNotice([])).toBeUndefined();
  expect(renamedNotice(["shop"])).toBe(
    "Also changed in the manifest of shop. If you keep a manifest file in a repo, change the name there too.",
  );
  expect(renamedNotice(["blog", "shop"])).toContain("the manifests of blog, shop.");
});
