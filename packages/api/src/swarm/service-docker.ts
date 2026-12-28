/**
 * The Docker client for creating and updating swarm services.
 *
 * A service pulls its image on the node that runs it, with the login the
 * manager got in the `X-Registry-Auth` header of the create or update request.
 * `@otterdeploy/docker` accepts that login as `authconfig` on both calls but
 * leaves it in the JSON body, where the engine ignores it. So a private image
 * never started on an added server: every node pulled it anonymously. The
 * manager itself hid that, because it pulls beforehand with the login.
 *
 * This moves the login from the body to the header, on the way out.
 */
import {
  createTransportFromEnv,
  type DialOptions,
  Docker,
  type Transport,
} from "@otterdeploy/docker";

/** The engine version `Docker.fromEnv` asks for. */
const API_VERSION = "v1.47";

/** The header's value. The engine reads the URL-safe alphabet WITH padding,
 *  which is neither of Buffer's two spellings. */
export function registryAuthHeader(login: object): string {
  return Buffer.from(JSON.stringify(login))
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

function loginToHeader(options: DialOptions): DialOptions {
  const { body } = options;
  if (typeof body !== "object" || body === null || !("authconfig" in body)) return options;
  const { authconfig, ...rest } = body;
  if (typeof authconfig !== "object" || authconfig === null) return { ...options, body: rest };
  return {
    ...options,
    body: rest,
    headers: { ...options.headers, "X-Registry-Auth": registryAuthHeader(authconfig) },
  };
}

function withServiceLogin(transport: Transport): Transport {
  return {
    dial: (options) => transport.dial(loginToHeader(options)),
    dialStream: (options) => transport.dialStream(options),
    dialHijack: (options) => transport.dialHijack(options),
    destroy: () => transport.destroy(),
  };
}

/** `Docker.fromEnv`, whose service calls carry their registry login. */
export function serviceDocker(): Docker {
  return Docker.fromTransport(withServiceLogin(createTransportFromEnv()), {
    apiVersion: API_VERSION,
  });
}
