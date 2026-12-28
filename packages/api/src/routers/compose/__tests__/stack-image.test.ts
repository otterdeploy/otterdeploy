import { describe, expect, it } from "vite-plus/test";

import { stackServiceImage } from "../stack-image";

describe("stackServiceImage", () => {
  const declared = { image: "ghcr.io/acme/web:latest" };
  const pinned = `ghcr.io/acme/web:abc@sha256:${"a".repeat(64)}`;

  it("runs exactly what a remote BuildKit pushed, not wherever the tag points", () => {
    expect(stackServiceImage(declared, pinned)).toBe(pinned);
  });

  it("otherwise keeps the declared image first, then the locally built one", () => {
    expect(stackServiceImage(declared, "otterdeploy-local/s-web:abc")).toBe(declared.image);
    expect(stackServiceImage({ image: null }, "otterdeploy-local/s-web:abc")).toBe(
      "otterdeploy-local/s-web:abc",
    );
    expect(stackServiceImage({ image: null }, undefined)).toBeNull();
  });
});
