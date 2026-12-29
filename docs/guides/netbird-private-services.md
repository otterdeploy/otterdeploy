# Private web services with NetBird

Use **Service → Settings → Networks → NetBird HTTPS** to give approved devices an HTTPS address. A Compose child has the same setting. OtterDeploy manages one persistent NetBird Reverse Proxy service per selected endpoint. The address uses a random label under the proxy cluster's domain. Deploying a new image or scaling a service keeps that address.

An authorized device resolves the private address through NetBird DNS and reaches the proxy through WireGuard. The proxy checks the device group, terminates HTTPS and connects to the Swarm service over HTTP by its internal DNS name. Keep the application's own login enabled. No public Caddy host, public DNS record or published Docker port is needed.

## Which network controls access?

- **NetBird** controls who can open the HTTPS address. Only peers connected to the approved NetBird account and in an allowed device group can use it. A LAN connection or a Tailscale connection alone grants no access.
- **Swarm** connects the proxy to the application. The selected overlay must already be shared by the proxy and the service. OtterDeploy checks the service attachment. The operator verifies the proxy attachment and Docker DNS from every proxy replica.
- **The HTTP target port** is the container port the proxy calls. It does not grant access or open a host port. Other workloads on a shared overlay may reach that port directly. Use a dedicated overlay and restrict access to the origin if isolation from other containers matters.

## Define the provider

One workspace connects to one NetBird account. The built-in provider key is `netbird`. The workspace connection determines which account that key means. A service manifest cannot supply a management URL, API token, proxy, or groups. Other provider names are rejected.

1. Install the matching OtterDeploy migration, server, worker and web app. Use the matching CLI for manifest changes. The implementation targets the NetBird 0.86 private reverse proxy API.
2. As a workspace admin, open **Settings → Workspace → Private networking**. Select **NetBird Cloud** for `https://api.netbird.io` or **Self-hosted** for your NetBird management API's HTTPS origin. Use the management server here. The app domain and the proxy cluster domain are configured separately.
3. Enter a personal access token for a dedicated NetBird admin with account, group and Reverse Proxy permissions. Choose **Connect NetBird**. OtterDeploy verifies the account, ensures the `otterdeploy-nodes` group exists and stores the token encrypted. The proxy registration token stays on the proxy.
4. Check the displayed account ID and management API address. **Verify connection** checks the account again. **Replace token** preserves the account. To change accounts, withdraw all routes, disconnect and review each project's network after reconnecting.

## Define the project network

An OtterDeploy project uses a single approved combination of the workspace account, private proxy cluster, allowed device groups and Swarm overlay. Keep environments on separate networks unless you intend to share access.

1. Prepare an account-owned NetBird proxy cluster with private mode enabled, its own registration token, cluster domain and `NB_PROXY_PRIVATE=true`. Keep ordinary listeners and health checks on loopback. Publish no ports and mount no Docker socket.
2. Install and renew a matching wildcard certificate on every proxy using DNS-01. Use a neutral suffix. Check the public zone, including inherited wildcards, for fallback records. Reserve the suffix and its wildcard with TXT-only records if needed. No per-app CNAME is necessary under a registered cluster domain.
3. Choose the app network. The default for a project named `tools` is `otterdeploy-tools`. For a dedicated overlay, deploy the app internally first. An installation administrator can open **Service → Settings → Networks → Create overlay**, enter a name such as `tools-netbird` and choose **Create overlay**. This creates an attachable Swarm overlay with cross-node encryption. **Save networks** redeploys the service to join it. To reuse an existing overlay, select it, choose **Attach** and save.
4. Attach every proxy replica to the same overlay in its deployment configuration. Verify it resolves the stable service name and reaches the container's HTTP port. OtterDeploy does not install or reconfigure the proxy.
5. In **Project → Settings → NetBird network**, verify the workspace provider, choose the online private proxy, select the exact overlay and check one or more device groups. **All** is excluded. Select **Save NetBird network** to see the service manifest setting. A new overlay appears after a project service is attached. Use **Refresh NetBird settings** to reload the options.
6. Group changes apply to all NetBird HTTPS services in the project. Withdraw existing routes before moving the project to another cluster, account or overlay.

## Enable an app

Open **Service → Settings → Networks → NetBird HTTPS**. Review the inherited groups, proxy and overlay, then enable the switch. New services using the default network can stage the switch before the first deployment. Disable public previews and remove public domains, preview routes and published TCP or UDP ports first. A single HTTP port or unique primary HTTP port is selected automatically. Choose a port for ambiguous services. For legacy services with no port metadata, an administrator can import a verified internal HTTP port.

## Declare access in a v1 manifest

```yaml
version: 1
project: tools
services:
  web:
    source: image
    image: nginx:alpine
    ports:
      - container: 80
        appProtocol: http
        primary: true
    network:
      provider: netbird
      swarmNetwork: otterdeploy-tools
      targetPort: 80
composes:
  utilities:
    source: inline
    content: |
      services:
        dashboard:
          image: nginx:alpine
          ports: ["80"]
    services:
      dashboard:
        network:
          provider: netbird
          swarmNetwork: otterdeploy-tools
          targetPort: 80
```

This example is for the OtterDeploy Swarm driver. It records the Compose TCP target as an internal HTTP port. Running that YAML directly with Docker Compose can publish a host port. Compose `expose` alone supplies no port metadata to OtterDeploy.

This example assumes the project's automatic `otterdeploy-tools` overlay is approved and shared with the proxy. Use the exact name shown in **Networks**. OtterDeploy rejects another provider, a different network, or a request that tries to override device groups. The group list and proxy belong to the project administrator.

`network.targetPort` selects a declared HTTP port. On first setup you can omit it when there is one HTTP port or one primary HTTP port. On later applies omitting it keeps the saved selection. Omitting `network` leaves the live binding alone. Keep the manifest in sync with UI changes. Use the Compose file's service key, even if the child has a different display name. Git stacks can queue the request before the child exists.

## Verify the rollout

**Active in NetBird** means the controller verified the overlay ID on every running Swarm replica and found no published ports. It also read back the active NetBird service with the expected private mode, cluster, access groups and single direct target. A successful deployment wakes the controller. It also checks for drift every two minutes. If the controller detects a missing overlay or mismatched live service, it asks NetBird to suspend the route and checks again. Failed attempts back off from ten seconds to five minutes.

Check the full request path before retiring a previous entry point.

- From an approved device, check HTTPS certificate trust, application login, redirects and any WebSockets the app uses.
- From a connected device outside the selected groups and from a device with NetBird disconnected, confirm that no request reaches the backend. Test with an unauthorized device that has access to a different service on the same proxy.
- Verify that the service has no published host ports or public ingress. Review external Cloudflare tunnels, old gateways and public aliases separately. OtterDeploy cannot remove routes it does not own.
- Deploy another image and verify the same private address and NetBird service ID. Test group removal and check denial again after DNS and policy caches expire.

## Withdraw access

Turn off **NetBird HTTPS** or replace the entire network block with `network: { provider: netbird, enabled: false }`. Deleting a resource also queues withdrawal. The controller disables the owned service, reads it back, deletes its exact ID and checks for absence. A pending removal still blocks public exposure. Once confirmed, the service stays internal. Enabling it again creates a fresh address.

If NetBird is unreachable or disconnected, earlier access can continue. Reconnect the original management account and check the pending status. For urgent revocation, isolate the origin or disable the affected service in NetBird. Removing a credential alone does not close an existing route. Keep the workspace and management credential until all withdrawals finish. Before downgrading, withdraw all private bindings and verify that the services have disappeared in NetBird.
