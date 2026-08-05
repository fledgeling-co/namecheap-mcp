import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Route53Provider } from "../src/providers/route53/index.js";
import { registerDnsTools } from "../src/tools/dns.js";

const server = new McpServer({ name: "t", version: "0" });
registerDnsTools(server, new ProviderRegistry({ providers: [new Route53Provider()] }));
const t = (server as any)._registeredTools;

for (const call of [
  { tool: "get_dns_records", args: { domain: "diolog.app" } },
  { tool: "get_nameservers", args: { domain: "diolog.app" } },
  { tool: "set_nameservers", args: { domain: "diolog.app", mode: "custom", nameservers: ["a.x.com", "b.x.com"] } },
  { tool: "get_dns_records", args: { domain: "not-a-real-domain-xyz.com" } },
]) {
  const r = await t[call.tool].handler(call.args);
  console.log(`\n### ${call.tool} ${JSON.stringify(call.args).slice(0, 60)}  isError=${r.isError ?? false}`);
  console.log(r.content[0].text.split("\n").slice(0, 6).join("\n"));
}
