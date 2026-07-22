/**
 * Numeric Namecheap transfer StatusID -> human meaning + coarse phase.
 * Source: https://www.namecheap.com/support/api/transfer-statuses/
 *
 * Namecheap groups outcomes as WAITINGFOREPP / CANCELED / COMPLETED but the API
 * returns granular numeric StatusIDs. We map them so an agent can reason about
 * "is this done, waiting on me, or dead?" without memorising the table.
 */

export type TransferPhase = "pending" | "action_required" | "completed" | "canceled" | "unknown";

interface TransferStatusMeaning {
  description: string;
  phase: TransferPhase;
}

const STATUS: Record<string, TransferStatusMeaning> = {
  // --- Namecheap-side (negative) ---
  "-202": { description: "Unable to retrieve expiration date from WHOIS database", phase: "pending" },
  "-22": { description: "Waiting for EPP/authorization code from customer", phase: "action_required" },
  "-5": { description: "Authorization mail will be sent shortly", phase: "pending" },
  "-4": {
    description: "Canceled — domain is locked at current registrar, or is not yet 60 days old",
    phase: "canceled",
  },
  "-2": { description: "Resubmitted — queued for transfer", phase: "pending" },
  "-1": { description: "EPP provided / queued for transfer", phase: "pending" },

  // --- Provider-side (positive) ---
  "0": { description: "Transfer request created — awaiting fax", phase: "action_required" },
  "1": { description: "WHOIS information matches", phase: "pending" },
  "2": { description: "Canceled due to WHOIS error", phase: "canceled" },
  "3": { description: "Pending due to domain status", phase: "pending" },
  "4": { description: "Canceled due to domain status", phase: "canceled" },
  "5": { description: "Transferred and paid successfully", phase: "completed" },
  "6": { description: "Transfer incomplete — charge problem", phase: "action_required" },
  "7": { description: "Frozen due to charge problem", phase: "action_required" },
  "8": { description: "NSI rejected transfer", phase: "canceled" },
  "9": { description: "Awaiting auto verification of transfer request", phase: "pending" },
  "10": {
    description: "Transfer in process — acquiring current WHOIS for transfer verification",
    phase: "pending",
  },
  "11": { description: "Auto verification of transfer request initiated", phase: "pending" },
  "12": { description: "Awaiting auto transfer string validation", phase: "pending" },
  "13": { description: "Domain awaiting transfer initiation", phase: "pending" },
  "14": { description: "Domain transfer initiated and awaiting approval", phase: "pending" },
  "15": { description: "Canceled — cannot obtain domain contacts from WHOIS", phase: "canceled" },
  "16": { description: "Canceled — domain contacts did not respond to verification e-mail", phase: "canceled" },
  "17": { description: "Canceled — domain contacts did not approve transfer of domain", phase: "canceled" },
  "18": { description: "Canceled — domain validation string is invalid", phase: "canceled" },
  "19": {
    description: "Canceled — WHOIS information provided does not match current registrant",
    phase: "canceled",
  },
  "20": {
    description: "Canceled — domain is currently not registered and cannot be transferred",
    phase: "canceled",
  },
  "21": {
    description: "Canceled — domain is already registered in account and cannot be transferred",
    phase: "canceled",
  },
  "22": {
    description: "Canceled — domain is locked at current registrar, or is not yet 60 days old",
    phase: "canceled",
  },
  "23": { description: "Canceled — transfer already initiated for this domain", phase: "canceled" },
  "24": { description: "Canceled — unable to transfer due to unknown error", phase: "canceled" },
  "25": {
    description: "Canceled — the current registrar has rejected transfer (contact them for details)",
    phase: "canceled",
  },
  "26": { description: "Canceled — transfer authorization fax not received", phase: "canceled" },
  "27": { description: "Canceled by customer", phase: "canceled" },
  "28": { description: "Fax received — awaiting registrant verification", phase: "pending" },
  "29": { description: "Awaiting manual fax verification", phase: "pending" },
  "30": { description: "Canceled — domain name is invalid or is invalid for transfers", phase: "canceled" },
  "31": { description: "Canceled — domain is currently undergoing transfer by another registrar", phase: "canceled" },
  "32": {
    description: "Canceled — invalid EPP/authorization key (contact current registrar for the correct key)",
    phase: "canceled",
  },
  "33": { description: "Canceled — cannot transfer domain from name-only account", phase: "canceled" },
  "34": {
    description: "Unable to complete transfer — transfers must include a change in registrar",
    phase: "canceled",
  },
  "35": { description: "Transfer request not yet submitted", phase: "pending" },
  "36": { description: "Canceled — account is not authorized to perform domain transfers", phase: "canceled" },
  "37": {
    description: "Canceled — domain was not retagged (or not in time) by losing registrar",
    phase: "canceled",
  },
  "45": { description: "Order canceled", phase: "canceled" },
  "48": {
    description: "Canceled — registrant-to-registrant transfer only allowed into retail accounts",
    phase: "canceled",
  },
  "49": { description: "Canceled — maximum registration period exceeded", phase: "canceled" },
  "50": { description: "Canceled — cannot transfer premium name", phase: "canceled" },
  "51": { description: "Canceled — registrant info is missing", phase: "canceled" },
};

export function describeTransferStatus(statusId: string | number | undefined): TransferStatusMeaning {
  if (statusId === undefined || statusId === null || `${statusId}`.trim() === "") {
    return { description: "Unknown transfer status", phase: "unknown" };
  }
  const key = `${statusId}`.trim();
  return STATUS[key] ?? { description: `Unrecognised transfer status (StatusID ${key})`, phase: "unknown" };
}
