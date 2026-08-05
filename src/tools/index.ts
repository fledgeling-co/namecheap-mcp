import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { registerDomainTools } from "./domains.js";
import { registerLifecycleTools } from "./lifecycle.js";
import { registerDnsTools } from "./dns.js";
import { registerEmailTools } from "./email.js";
import { registerTransferTools } from "./transfer.js";
import { registerAccountTools } from "./account.js";

/**
 * Register every tool.
 *
 * The DNS tools take the registry, because DNS is the surface all three
 * providers share. The rest still take the Namecheap client directly: renewal,
 * transfer, registrar lock, privacy and email forwarding exist in no other
 * provider this server speaks to, so there is nothing to route between. They
 * take the registry too, only to work out where a domain lives and refuse with
 * a reason when it is elsewhere — which is the honest answer rather than a
 * silent Namecheap call against a domain Namecheap does not hold.
 */
export function registerAllTools(server: McpServer, registry: ProviderRegistry, client: NamecheapClient): void {
  registerDomainTools(server, client, registry);
  registerLifecycleTools(server, client, registry);
  registerDnsTools(server, registry);
  registerEmailTools(server, client, registry);
  registerTransferTools(server, client, registry);
  registerAccountTools(server, client, registry);
}
