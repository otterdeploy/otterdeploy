import * as z from "zod";

export const netbirdDomain = z
  .string()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "Use a lowercase hostname without a scheme, port or path.",
  );

export const publicMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const address = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

// These segments are also the alphabet of the raw URI matcher at the edge.
// A wildcard consumes descendants only. No root, empty or dot segments.
const path = z
  .string()
  .max(512)
  .regex(
    /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9_.~-]*\/)*[A-Za-z0-9_~-][A-Za-z0-9_.~-]*(?:\/\*?)?$/,
    "Use an exact path such as /auth/callback or a subtree such as /hooks/*.",
  );

const rule = z.strictObject({
  path,
  methods: z.array(z.enum(publicMethods)).min(1).max(publicMethods.length),
  allowedIps: z.array(address).min(1).max(64).optional(),
});

export type PublicRoute = z.infer<typeof rule>;

function covers(pattern: string, other: string) {
  return pattern === other || (pattern.endsWith("/*") && other.startsWith(pattern.slice(0, -1)));
}

export const publicRoutesSchema = z
  .array(rule)
  .max(32)
  .superRefine((routes, ctx) => {
    if (routes.length > 32) return;
    for (const [i, route] of routes.entries()) {
      if (new Set(route.methods).size !== route.methods.length) {
        ctx.addIssue({ code: "custom", path: [i, "methods"], message: "Select each method once." });
      }
      const overlap = routes
        .slice(0, i)
        .some(
          (other) =>
            (covers(other.path, route.path) || covers(route.path, other.path)) &&
            other.methods.some((method) => route.methods.includes(method)),
        );
      if (overlap)
        ctx.addIssue({
          code: "custom",
          path: [i, "path"],
          message: "Public paths cannot overlap for the same method.",
        });
    }
  });
