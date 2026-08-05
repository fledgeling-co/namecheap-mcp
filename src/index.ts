#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { describeConfig, loadConfig } from "./config.js";
import { describeGodaddy, loadGodaddyAccounts } from "./config-godaddy.js";
import { NamecheapClient } from "./client.js";
import { NamecheapConfigError } from "./errors.js";
import { registerAllTools } from "./tools/index.js";
import { ProviderRegistry } from "./providers/registry.js";
import { NamecheapProvider } from "./providers/namecheap/index.js";
import { GodaddyProvider } from "./providers/godaddy/index.js";
import { Route53Provider } from "./providers/route53/index.js";
import type { DnsProvider } from "./providers/types.js";

const NAME = "namecheap-mcp";
const VERSION = "0.2.0";

async function main(): Promise<void> {
  let config;
  let godaddyAccounts;
  try {
    config = await loadConfig();
    godaddyAccounts = loadGodaddyAccounts();
  } catch (err) {
    if (err instanceof NamecheapConfigError) {
      // stderr only — stdout is the MCP protocol channel and must not be polluted.
      process.stderr.write(`[${NAME}] startup failed: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const client = new NamecheapClient(config);

  // Order is the routing order, cheapest lookup first: Route 53 needs one
  // list-hosted-zones, Namecheap one paginated getList, and GoDaddy has no list
  // endpoint at all so it probes per account and goes last.
  const route53 = new Route53Provider();
  const providers: DnsProvider[] = [route53, new NamecheapProvider(client)];
  if (godaddyAccounts.length > 0) providers.push(new GodaddyProvider({ accounts: godaddyAccounts }));

  const registry = new ProviderRegistry({ providers });

  process.stderr.write(`[${NAME}] v${VERSION} ready — ${describeConfig(config)} ${describeGodaddy(godaddyAccounts)}\n`);
  if (!config.sandbox) {
    process.stderr.write(`[${NAME}] PRODUCTION mode: register/renew/reactivate/transfer will spend real money.\n`);
  }
  // Probed rather than assumed: an absent binary makes Route 53 quietly
  // unroutable, and a user who configured nothing else would otherwise see
  // "no provider holds this domain" with no idea why.
  if (!(await route53.available())) {
    process.stderr.write(
      `[${NAME}] the aws CLI was not found, so Route 53 is unavailable. Install it (brew install awscli) if you want it.\n`,
    );
  }

  const server = new McpServer({ name: NAME, version: VERSION });
  registerAllTools(server, registry, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[${NAME}] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
