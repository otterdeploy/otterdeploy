import { describe, expect, it } from "vite-plus/test";

import { interpolateKnown } from "../env";

describe("healthcheck variables", () => {
  const vars = { CLICKHOUSE_PASSWORD: "s3cret" };

  it("fills in a stack variable, the way compose does everywhere else", () => {
    expect(interpolateKnown("clickhouse-client --password ${CLICKHOUSE_PASSWORD}", vars)).toBe(
      "clickhouse-client --password s3cret",
    );
  });

  it("leaves what the stack does not define for the container's own shell", () => {
    expect(interpolateKnown("pg_isready -U ${POSTGRES_USER} -h ${HOST:-localhost}", vars)).toBe(
      "pg_isready -U ${POSTGRES_USER} -h localhost",
    );
  });

  it("keeps an escaped ref literal", () => {
    expect(interpolateKnown("echo $${CLICKHOUSE_PASSWORD}", vars)).toBe(
      "echo ${CLICKHOUSE_PASSWORD}",
    );
  });
});
