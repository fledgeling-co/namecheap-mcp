import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { namecheapProvenance, provenance, refuseIfNotNamecheap } from "./routing.js";
import { describeTransferStatus } from "../transfer-status.js";
import { DESTRUCTIVE, guard, ok, READ_ONLY, requiresConfirmation, type ToolResult } from "./util.js";

export function registerTransferTools(server: McpServer, client: NamecheapClient, registry: ProviderRegistry): void {
  // --- transfer_domain --------------------------------------------------------
  server.registerTool(
    "transfer_domain",
    {
      title: "Transfer a domain in to Namecheap (PAID)",
      description:
        "Initiate an inbound domain transfer to Namecheap. THIS SPENDS MONEY (a transfer usually includes one year of " +
        "renewal) and needs confirm=true. Before transferring you must, at the losing registrar: unlock the domain and " +
        "obtain its EPP/auth code (pass it as eppCode; required for most gTLDs like .com/.net/.org). The domain must " +
        "generally be >60 days old and not within 60 days of a prior transfer. Track progress with get_transfer_status.",
      inputSchema: {
        domain: z.string().min(3),
        years: z.number().int().min(1).max(10).default(1).describe("Years to add (usually 1)."),
        eppCode: z.string().optional().describe("EPP/auth code from the current registrar (required for most gTLDs)."),
        enablePrivacy: z.boolean().default(true).describe("Add free WhoisGuard/domain privacy where supported."),
        promotionCode: z.string().optional(),
        confirm: z.boolean().default(false).describe("Must be true to place the paid transfer order."),
      },
      outputSchema: {
        ...provenance,
        domain: z.string().optional(),
        transferStarted: z.boolean(),
        transferId: z.string().optional(),
        statusId: z.string().optional(),
        statusDescription: z.string().optional(),
        chargedAmount: z.string().optional(),
        orderId: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ domain, years, eppCode, enablePrivacy, promotionCode, confirm }): Promise<ToolResult> =>
      guard(async () => {
        if (!confirm) {
          return requiresConfirmation(
            `Would start an inbound transfer of ${domain} (${years}yr) in ${client.sandbox ? "SANDBOX" : "PRODUCTION"}, ` +
              `charging your balance.${eppCode ? "" : " No EPP code supplied — most gTLDs will reject the transfer without one."}`,
          );
        }
        const res = await client.createTransfer({ domain, years, eppCode, promotionCode, enablePrivacy });
        const meaning = describeTransferStatus(res.statusId);
        const started = res.transfer === "true";
        return ok(
          started
            ? `Transfer of ${res.domainName} started (TransferID ${res.transferId ?? "?"}, status: ${meaning.description}).`
            : `Transfer of ${domain} was not accepted (Transfer=${res.transfer}, status: ${meaning.description}).`,
          {
            ...namecheapProvenance(client),
            ...(res.domainName ? { domain: res.domainName } : {}),
            transferStarted: started,
            ...(res.transferId ? { transferId: res.transferId } : {}),
            ...(res.statusId ? { statusId: res.statusId } : {}),
            statusDescription: meaning.description,
            ...(res.chargedAmount ? { chargedAmount: res.chargedAmount } : {}),
            ...(res.orderId ? { orderId: res.orderId } : {}),
          },
        );
      }),
  );

  // --- get_transfer_status ----------------------------------------------------
  server.registerTool(
    "get_transfer_status",
    {
      title: "Get domain transfer status",
      description:
        "Look up the status of an in-progress or completed inbound transfer by its TransferID (returned from " +
        "transfer_domain). Maps Namecheap's numeric StatusID to a plain-English meaning and a coarse phase " +
        "(pending / action_required / completed / canceled). Read-only.",
      inputSchema: { transferId: z.string().describe("The TransferID from transfer_domain.") },
      outputSchema: {
        ...provenance,
        transferId: z.string(),
        statusId: z.string().optional(),
        rawStatus: z.string().optional(),
        description: z.string(),
        phase: z.string(),
      },
      annotations: READ_ONLY,
    },
    async ({ transferId }): Promise<ToolResult> =>
      guard(async () => {
        const res = await client.getTransferStatus(transferId);
        const meaning = describeTransferStatus(res.statusId);
        return ok(
          `Transfer ${res.transferId}: ${meaning.description} [${meaning.phase}]${res.status ? ` (raw: ${res.status})` : ""}`,
          {
            ...namecheapProvenance(client),
            transferId: res.transferId,
            ...(res.statusId ? { statusId: res.statusId } : {}),
            ...(res.status ? { rawStatus: res.status } : {}),
            description: meaning.description,
            phase: meaning.phase,
          },
        );
      }),
  );
}
