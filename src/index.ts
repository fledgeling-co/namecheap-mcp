#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { describeConfig, loadConfig } from "./config.js";
import { NamecheapClient } from "./client.js";
import { NamecheapConfigError } from "./errors.js";
import { registerAllTools } from "./tools/index.js";

const NAME = "namecheap-mcp";
const VERSION = "0.1.0";

async function main(): Promise<void> {
  let config;
  try {
    config = await loadConfig();
  } catch (err) {
    if (err instanceof NamecheapConfigError) {
      // stderr only — stdout is the MCP protocol channel and must not be polluted.
      process.stderr.write(`[${NAME}] startup failed: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  // Startup banner (stderr). The sandbox/mode note is baked into config here
  // rather than exposed as a tool, per design. Never logs the API key.
  process.stderr.write(`[${NAME}] v${VERSION} ready — ${describeConfig(config)}\n`);
  if (!config.sandbox) {
    process.stderr.write(
      `[${NAME}] PRODUCTION mode: register/renew/reactivate/transfer will spend real money.\n`,
    );
  }

  const client = new NamecheapClient(config);
  const server = new McpServer({
    name: NAME,
    version: VERSION,
  });

  registerAllTools(server, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[${NAME}] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
