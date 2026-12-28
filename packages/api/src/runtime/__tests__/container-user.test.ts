/** Who a container runs as reaches every backend, and only when it is set. */
import { describe, expect, it } from "vite-plus/test";

import type { ContainerSpec } from "../types";

import { serviceToSpec } from "../../otterd/translate";
import { buildServiceSpec } from "../../swarm/internals";
import { buildContainerOptions } from "../docker-driver-helpers";

const spec = (user?: string | null): ContainerSpec => ({
  resourceId: "res_1",
  resourceName: "web",
  projectSlug: "shop",
  serviceName: "shop-web",
  internalHostname: "web",
  image: "app:1",
  user,
  env: {},
  replicas: 1,
  restart: { condition: "any", delayMs: 5000 },
  ports: [],
  mounts: [],
  forceUpdateCounter: 0,
});

/** The user in what each backend is sent. */
const sent = (user?: string | null) => ({
  swarm: buildServiceSpec(spec(user), "net").TaskTemplate.ContainerSpec,
  docker: buildContainerOptions(spec(user), "web-0", "net"),
  otterd: serviceToSpec(spec(user), { nodeId: null }).unwrap().task.container,
});

describe("a container's user", () => {
  it.each(["root", "0:0", "1000"])("%s", (user) => {
    const { swarm, docker, otterd } = sent(user);
    expect([swarm.User, docker.User, otterd.user]).toEqual([user, user, user]);
  });

  it.each([null, undefined])("%s leaves it to the image", (user) => {
    const { swarm, docker, otterd } = sent(user);
    expect(swarm).not.toHaveProperty("User");
    expect(docker).not.toHaveProperty("User");
    expect(otterd).not.toHaveProperty("user");
  });
});
