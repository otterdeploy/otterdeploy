import { oc } from "@orpc/contract";
import { publicRoutesSchema } from "@otterdeploy/shared/netbird-routes";
import * as z from "zod";

import { projectRefs } from "../../authz/project-refs";
import { netbirdNetworkSchema, serviceNetworkSchema } from "../../stack/manifest/network";
import { projectIdField, resourceIdField } from "../project/contract/shared";

const project = z.object({ projectId: projectIdField });
const endpoint = project.extend({ resourceId: resourceIdField });
const port = z.number().int().min(1).max(65535);
const profile = z.object({
  network: z.string().min(1),
  clusterId: z.string().min(1),
  groupIds: z.array(z.string().min(1)).min(1).max(64),
});
const status = z.object({
  domain: z.string(),
  status: z.enum(["pending", "active", "removing", "error"]),
  lastError: z.string().nullable(),
});
const provider = z.object({
  provider: z.literal("netbird"),
  managementUrl: z.url(),
  accountId: z.string().min(1),
});
const options = z.object({
  connection: provider,
  projectNetwork: z.string(),
  profileMismatch: z.boolean(),
  clusters: z.array(z.object({ id: z.string(), address: z.string() })),
  networks: z.array(z.string()),
  groups: z.array(z.object({ id: z.string(), name: z.string(), peerCount: z.number() })),
  profile: profile.nullable(),
  bindings: z.array(status),
});
const policy = z.object({
  connected: z.boolean(),
  projectNetwork: z.string(),
  network: z
    .object({
      provider: z.literal("netbird"),
      swarmNetwork: z.string(),
      proxyDomain: z.string(),
      groupIds: z.array(z.string()),
    })
    .nullable(),
});
const access = policy.extend({
  attached: z.boolean(),
  hasPorts: z.boolean(),
  ports: z.array(z.object({ port, primary: z.boolean() })),
  binding: status
    .extend({
      enabled: z.boolean(),
      publicRoutes: publicRoutesSchema,
      port: port.nullable(),
      requestedPort: port.nullable(),
      checkedAt: z.date().nullable(),
    })
    .nullable(),
});
const projectPath = "/mesh/projects/{projectId}";
const servicePath = `${projectPath}/services/{resourceId}` as const;
const tags = ["mesh"];
export const privateContract = {
  networkPolicy: oc
    .route({ method: "GET", path: `${projectPath}/network`, tags })
    .input(project)
    .output(policy),
  privateOptions: oc
    .route({ method: "GET", path: projectPath, tags })
    .input(project)
    .output(options),
  configurePrivate: oc
    .route({ method: "PUT", path: projectPath, tags })
    // These are NetBird identifiers. projectId scopes the project, and the
    // handler checks the external identity against the workspace connection.
    .meta(projectRefs({ clusterId: "none", "connection.accountId": "none" }))
    .input(project.extend({ ...profile.shape, connection: provider }))
    .output(z.object({ saved: z.boolean() })),
  serviceAccess: oc
    .route({ method: "GET", path: servicePath, tags })
    .input(endpoint)
    .output(access),
  setServiceAccess: oc
    .route({ method: "PUT", path: servicePath, tags })
    .input(endpoint.extend({ network: serviceNetworkSchema }))
    .output(access),
  importServicePort: oc
    .route({ method: "POST", path: `${servicePath}/import`, tags })
    .input(endpoint.extend({ network: netbirdNetworkSchema.extend({ targetPort: port }) }))
    .output(access),
};
