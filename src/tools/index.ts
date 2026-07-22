import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import { registerDomainTools } from "./domains.js";
import { registerLifecycleTools } from "./lifecycle.js";
import { registerDnsTools } from "./dns.js";
import { registerEmailTools } from "./email.js";
import { registerTransferTools } from "./transfer.js";
import { registerAccountTools } from "./account.js";

/** Register every namecheap-mcp tool on the server. */
export function registerAllTools(server: McpServer, client: NamecheapClient): void {
  registerDomainTools(server, client);
  registerLifecycleTools(server, client);
  registerDnsTools(server, client);
  registerEmailTools(server, client);
  registerTransferTools(server, client);
  registerAccountTools(server, client);
}
