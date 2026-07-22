import { NamecheapApiError, NamecheapConfigError } from "../errors.js";
import { DnsOperationError } from "../dns.js";

/** Minimal shape of an MCP tool result (subset of the SDK's CallToolResult we use). */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [k: string]: unknown;
}

export function ok(summary: string, structured?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: summary }],
    ...(structured ? { structuredContent: structured } : {}),
  };
}

export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Convert any thrown error into an MCP tool-execution error result. Per the
 * 2025-11-25 spec, tool-level failures are reported via `isError: true` with a
 * clear message (so the model can self-correct) rather than as protocol errors.
 */
export function toErrorResult(err: unknown): ToolResult {
  if (err instanceof NamecheapApiError) return fail(err.toActionableMessage());
  if (err instanceof NamecheapConfigError) return fail(`Configuration error: ${err.message}`);
  if (err instanceof DnsOperationError) return fail(`DNS operation error: ${err.message}`);
  if (err instanceof Error) return fail(`${err.name}: ${err.message}`);
  return fail(`Unexpected error: ${String(err)}`);
}

/** Run a tool body, funnelling every failure through {@link toErrorResult}. */
export async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    return toErrorResult(err);
  }
}

/** Standard annotation preset for a read-only, external-data tool. */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
/** A mutating but non-destructive, idempotent write (e.g. lock, set nameservers). */
export const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
/** A destructive or irreversible/paid action (register, renew, replace-all, transfer). */
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

/** Guard message returned when a paid/destructive tool is called without confirm:true. */
export function requiresConfirmation(what: string): ToolResult {
  return fail(
    `Refused: this is a paid/irreversible action and was called without confirmation.\n${what}\n\n` +
      "Re-invoke the same tool with confirm=true once you (and the user) have reviewed the above.",
  );
}
