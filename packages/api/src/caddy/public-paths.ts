import { publicRoutesSchema } from "@otterdeploy/shared/netbird-routes";

// OAuth codes and state can appear in the request, referrer or redirect.
// Filter only the access log, leaving the exchange with the app unchanged.
export const publicPathLogFormat = [
  "\t\tformat filter {",
  "\t\t\twrap json",
  "\t\t\tfields {",
  '\t\t\t\trequest>uri regexp "[?].*$" ""',
  "\t\t\t\trequest>headers>Referer delete",
  "\t\t\t\tresp_headers>Location delete",
  "\t\t\t}",
  "\t\t}",
];

// Match the original, escaped request URI, including a possible query string.
// Caddy's ordinary path matcher folds case and cleans paths. Here a decoded
// slash or a dot segment must never turn a different URL into a permitted one.
function uriPattern(path: string) {
  const segment = "[A-Za-z0-9_~-][A-Za-z0-9_.~-]*";
  const literal = path.replaceAll(".", "[.]");
  const pattern = path.endsWith("/*")
    ? literal.slice(0, -1) + segment + "(/" + segment + ")*/?"
    : literal;
  return "^" + pattern + "([?].*)?$";
}

// The final 404 and the order inside 'route' are intentional. Never fall
// through to the normal site's catch-all proxy, even for an empty policy.
export function publicPathLines(input: unknown, upstream: string): string[] {
  const rules = publicRoutesSchema.safeParse(input);
  const lines = ["\theader >Cache-Control no-store", "\troute {"];
  if (rules.success) {
    for (const [i, rule] of rules.data.entries()) {
      const matcher = "@public" + i;
      lines.push(
        "\t\t" + matcher + " {",
        "\t\t\tmethod " + rule.methods.join(" "),
        "\t\t\texpression `{http.request.orig_uri}.matches('" + uriPattern(rule.path) + "')`",
      );
      if (rule.allowedIps) lines.push("\t\t\tclient_ip " + rule.allowedIps.join(" "));
      lines.push(
        "\t\t}",
        "\t\treverse_proxy " + matcher + " " + upstream + " {",
        "\t\t\theader_up -X-HTTP-Method-Override",
        "\t\t\theader_up -X-HTTP-Method",
        "\t\t\theader_up -X-Method-Override",
        "\t\t\theader_up -X-Original-URL",
        "\t\t\theader_up -X-Rewrite-URL",
        "\t\t}",
      );
    }
  }
  lines.push("\t\trespond 404", "\t}");
  return lines;
}
