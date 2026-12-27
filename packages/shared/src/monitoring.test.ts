import { describe, expect, test } from "bun:test";

import {
  checkFormSchema,
  customDomainSchema,
  maintenanceFormSchema,
  statusPageSlugSchema,
  subscriberEmailSchema,
} from "./monitoring";

function messages(result: {
  success: boolean;
  error?: { issues: { path: PropertyKey[]; message: string }[] };
}) {
  return (result.error?.issues ?? []).map((i) => `${i.path.join(".")}: ${i.message}`);
}

const check = {
  name: "Storefront",
  protocol: "http",
  target: "https://shop.example.com/health",
  intervalSeconds: 60,
  timeoutMs: 10_000,
  enabled: true,
} as const;

describe("checkFormSchema", () => {
  test("accepts a well-formed check", () => {
    expect(checkFormSchema.safeParse(check).success).toBe(true);
  });

  test.each([
    ["http", "shop.example.com", "Enter a full URL starting with http:// or https://."],
    ["http", "ftp://shop.example.com", "Enter a full URL starting with http:// or https://."],
    ["tcp", "db.internal", "Enter a hostname and port, like db.example.com:5432."],
    ["tcp", "db.internal:99999", "Enter a hostname and port, like db.example.com:5432."],
    ["dns", "https://example.com", "Enter a hostname, like example.com."],
  ] as const)("refuses %s target %s under the target field", (protocol, target, message) => {
    const result = checkFormSchema.safeParse({ ...check, protocol, target });
    expect(messages(result)).toEqual([`target: ${message}`]);
  });

  test("accepts the target shape each protocol expects", () => {
    for (const [protocol, target] of [
      ["tcp", "db.example.com:5432"],
      ["tls", "example.com"],
      ["tls", "example.com:8443"],
      ["dns", "example.com"],
    ] as const) {
      expect(checkFormSchema.safeParse({ ...check, protocol, target }).success).toBe(true);
    }
  });

  test("holds the interval and the timeout to their bounds, each under its own field", () => {
    expect(
      messages(checkFormSchema.safeParse({ ...check, intervalSeconds: 5, timeoutMs: 1000 })),
    ).toEqual(["intervalSeconds: At least 30 seconds."]);
    expect(messages(checkFormSchema.safeParse({ ...check, timeoutMs: 100 }))).toEqual([
      "timeoutMs: At least 1000 ms.",
    ]);
    expect(
      messages(checkFormSchema.safeParse({ ...check, intervalSeconds: 30, timeoutMs: 31_000 })),
    ).toEqual(["timeoutMs: The timeout cannot be longer than the interval."]);
  });

  test("names the missing field", () => {
    expect(messages(checkFormSchema.safeParse({ ...check, name: "   " }))).toEqual([
      "name: Give the check a name.",
    ]);
  });
});

describe("statusPageSlugSchema", () => {
  test("lowercases and trims", () => {
    expect(statusPageSlugSchema.parse("  Public-Status ")).toBe("public-status");
  });

  test.each(["", "-lead", "trail-", "has space", "under_score", "a".repeat(64)])(
    "refuses %j",
    (slug) => {
      expect(statusPageSlugSchema.safeParse(slug).success).toBe(false);
    },
  );
});

describe("customDomainSchema", () => {
  test("normalises case and whitespace", () => {
    expect(customDomainSchema.parse(" Status.Example.COM ")).toBe("status.example.com");
  });

  test.each([
    ["https://status.example.com", "Enter only the hostname, without https:// or a path."],
    ["status.example.com/page", "Enter only the hostname, without https:// or a path."],
    ["localhost", "Enter a full hostname, like status.example.com."],
    ["bad_host.example.com", "Use letters, digits, hyphens and dots only."],
  ])("refuses %s", (value, message) => {
    const result = customDomainSchema.safeParse(value);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.message)).toContain(message);
  });
});

describe("subscriberEmailSchema", () => {
  test("lowercases an address", () => {
    expect(subscriberEmailSchema.parse("Reader@Example.com")).toBe("reader@example.com");
  });

  test("refuses a malformed one with a plain message", () => {
    const result = subscriberEmailSchema.safeParse("reader");
    expect(result.error?.issues.map((i) => i.message)).toEqual(["Enter a valid email address."]);
  });
});

describe("maintenanceFormSchema", () => {
  const window = {
    title: "Database upgrade",
    message: "",
    startsAt: "2026-10-12T21:00:00.000Z",
    endsAt: "2026-10-12T22:00:00.000Z",
    componentIds: [],
  };

  test("accepts a forward range", () => {
    expect(maintenanceFormSchema.safeParse(window).success).toBe(true);
  });

  test("refuses a window that ends when it starts or before", () => {
    for (const endsAt of ["2026-10-12T21:00:00.000Z", "2026-10-12T20:00:00.000Z"]) {
      expect(messages(maintenanceFormSchema.safeParse({ ...window, endsAt }))).toEqual([
        "endsAt: The window must end after it starts.",
      ]);
    }
  });
});
