import { describe, expect, it } from "vitest";
import { describeTransferStatus } from "../src/transfer-status.js";

describe("describeTransferStatus", () => {
  it("maps a completed transfer", () => {
    const s = describeTransferStatus("5");
    expect(s.phase).toBe("completed");
    expect(s.description).toMatch(/transferred/i);
  });

  it("maps a canceled (locked / <60 days) transfer", () => {
    expect(describeTransferStatus(22).phase).toBe("canceled");
  });

  it("maps a Namecheap-side queued status as pending", () => {
    expect(describeTransferStatus("-1").phase).toBe("pending");
  });

  it("maps a waiting-for-EPP status as action_required", () => {
    expect(describeTransferStatus("-22").phase).toBe("action_required");
  });

  it("returns unknown for a missing status", () => {
    expect(describeTransferStatus(undefined).phase).toBe("unknown");
    expect(describeTransferStatus("").phase).toBe("unknown");
  });

  it("returns unknown (but echoes the id) for an unrecognised status", () => {
    const s = describeTransferStatus("999");
    expect(s.phase).toBe("unknown");
    expect(s.description).toContain("999");
  });
});
