import { netbirdDomain, publicRoutesSchema } from "@otterdeploy/shared/netbird-routes";
import * as z from "zod";

// The provider authenticates the device. Swarm carries the proxy's HTTP
// request to the app. Only the project's administrator selects the audience.
export const netbirdNetworkSchema = z.strictObject({
  provider: z.literal("netbird"),
  enabled: z.literal(true).optional(),
  swarmNetwork: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("Approved Swarm network shared by the app and NetBird proxy"),
  domain: netbirdDomain
    .optional()
    .describe("Stable hostname under the approved NetBird proxy domain"),
  publicRoutes: publicRoutesSchema
    .optional()
    .describe("Public HTTPS exceptions. All other paths require NetBird."),
  targetPort: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe("HTTP port inside the container. Defaults to its primary HTTP port."),
});

export const serviceNetworkSchema = z.union([
  netbirdNetworkSchema,
  z.strictObject({ provider: z.literal("netbird"), enabled: z.literal(false) }),
]);

export type ServiceNetwork = z.infer<typeof serviceNetworkSchema>;
export type NetbirdNetwork = z.infer<typeof netbirdNetworkSchema>;

// Don't silently strip a legacy declaration, especially a withdrawal.
const retired = z
  .never({
    error: "Use network.provider, network.swarmNetwork and network.targetPort for NetBird HTTPS.",
  })
  .optional();
export const networkFields = {
  network: serviceNetworkSchema.optional(),
  privateAccess: retired,
  privatePort: retired,
};

// PostgreSQL jsonb can reorder keys. An invalid stored policy must still
// be replaceable by an explicit empty list.
function samePaths(desired: NetbirdNetwork, current: NetbirdNetwork) {
  const saved = publicRoutesSchema.safeParse(current.publicRoutes ?? []);
  return (
    saved.success &&
    JSON.stringify(publicRoutesSchema.parse(desired.publicRoutes ?? [])) ===
      JSON.stringify(saved.data)
  );
}

export function networkChanged(desired: ServiceNetwork | undefined, current?: NetbirdNetwork) {
  if (!desired) return false;
  if (desired.enabled === false) return !!current;
  return (
    desired.swarmNetwork !== current?.swarmNetwork ||
    (desired.domain !== undefined && desired.domain !== current?.domain) ||
    !samePaths(desired, current) ||
    (desired.targetPort !== undefined && desired.targetPort !== current?.targetPort)
  );
}
