import { expect, it } from "vite-plus/test";

import { renameServerIn } from "../manifest-rename-server";

const manifest = {
  project: "shop",
  services: {
    api: { source: "image", image: "api:1", server: "old" },
    web: { source: "image", image: "web:1", server: "other", env: { server: "old" } },
  },
  databases: { db: { engine: "postgres", server: "old" } },
  composes: { stack: { source: "inline", content: "server: old", server: "old" } },
  environments: {
    staging: { services: { api: { server: "old" }, web: null } },
    preview: { databases: { db: { server: "other" } } },
  },
};

it("renames the server of every kind of resource, in every environment, and nothing else", () => {
  expect(renameServerIn(manifest, "old", "new")).toEqual({
    project: "shop",
    services: {
      api: { source: "image", image: "api:1", server: "new" },
      // Its own variable of that name and value is not a placement.
      web: { source: "image", image: "web:1", server: "other", env: { server: "old" } },
    },
    databases: { db: { engine: "postgres", server: "new" } },
    composes: { stack: { source: "inline", content: "server: old", server: "new" } },
    environments: {
      staging: { services: { api: { server: "new" }, web: null } },
      preview: { databases: { db: { server: "other" } } },
    },
  });
});

it("a document that does not name the server is the same object", () => {
  expect(renameServerIn(manifest, "unknown", "new")).toBe(manifest);
  expect(renameServerIn({}, "old", "new")).toEqual({});
});
