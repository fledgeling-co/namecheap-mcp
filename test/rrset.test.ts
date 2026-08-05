import { describe, expect, it } from "vitest";
import { diffToChanges, expand, regroup, type Rrset } from "../src/providers/rrset.js";
import type { ProviderRecord } from "../src/providers/types.js";

const set = (name: string, type: Rrset["type"], ttl: number, values: string[]): Rrset => ({ name, type, ttl, values });

describe("expand", () => {
  it("turns one multi-value rrset into one row per value", () => {
    const rows = expand([set("www.example.com", "A", 300, ["1.1.1.1", "2.2.2.2", "3.3.3.3"])]);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.address)).toEqual(["1.1.1.1", "2.2.2.2", "3.3.3.3"]);
    expect(rows.every((r) => r.ttl === 300)).toBe(true);
  });

  it("gives every row from one set the same id, so regroup can rejoin them", () => {
    const rows = expand([set("www.example.com", "A", 300, ["1.1.1.1", "2.2.2.2"])]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(rows[0]?.id).toBe("www.example.com/A");
  });

  it("splits an MX value into priority and host", () => {
    const rows = expand([set("example.com", "MX", 3600, ["10 mail1.example.com", "20 mail2.example.com"])]);
    expect(rows[0]).toMatchObject({ mxPref: 10, address: "mail1.example.com" });
    expect(rows[1]).toMatchObject({ mxPref: 20, address: "mail2.example.com" });
  });

  it("leaves an MX value alone when it does not carry a priority", () => {
    const rows = expand([set("example.com", "MX", 3600, ["mail.example.com"])]);
    expect(rows[0]?.address).toBe("mail.example.com");
    expect(rows[0]?.mxPref).toBeUndefined();
  });
});

describe("regroup", () => {
  it("is the inverse of expand for a multi-value set", () => {
    const original = [set("www.example.com", "A", 300, ["1.1.1.1", "2.2.2.2", "3.3.3.3"])];
    const { sets, conflicts } = regroup(expand(original));
    expect(conflicts).toEqual([]);
    expect(sets).toEqual(original);
  });

  it("rejoins MX rows with their priority", () => {
    const original = [set("example.com", "MX", 3600, ["10 mail1.example.com", "20 mail2.example.com"])];
    const { sets } = regroup(expand(original));
    expect(sets).toEqual(original);
  });

  it("groups case-insensitively on name and type", () => {
    const rows: ProviderRecord[] = [
      { name: "WWW.example.com", type: "A", address: "1.1.1.1", ttl: 300 },
      { name: "www.example.com", type: "A", address: "2.2.2.2", ttl: 300 },
    ];
    const { sets } = regroup(rows);
    expect(sets).toHaveLength(1);
    expect(sets[0]?.values).toEqual(["1.1.1.1", "2.2.2.2"]);
  });

  it("reports a TTL disagreement rather than picking one silently", () => {
    // Route 53 stores one TTL per name+type. Two rows asking for different
    // TTLs is a request that cannot be satisfied, and the caller has to be
    // told which one they got.
    const rows: ProviderRecord[] = [
      { name: "www.example.com", type: "A", address: "1.1.1.1", ttl: 300 },
      { name: "www.example.com", type: "A", address: "2.2.2.2", ttl: 3600 },
    ];
    const { sets, conflicts } = regroup(rows);
    expect(sets[0]?.ttl).toBe(300);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("3600");
    expect(conflicts[0]).toContain("300");
  });
});

describe("diffToChanges", () => {
  const zone = "example.com";

  it("removing one value of three is an UPSERT with two, never a DELETE", () => {
    // The assertion this whole design exists for. A DELETE of the rrset would
    // take all three values with it.
    const current = [set("www.example.com", "A", 300, ["1.1.1.1", "2.2.2.2", "3.3.3.3"])];
    const rows = expand(current).filter((r) => r.address !== "2.2.2.2");
    const changes = diffToChanges(current, regroup(rows).sets, zone);

    expect(changes).toHaveLength(1);
    expect(changes[0]?.Action).toBe("UPSERT");
    expect(changes[0]?.ResourceRecordSet.ResourceRecords.map((r) => r.Value)).toEqual(["1.1.1.1", "3.3.3.3"]);
  });

  it("emits nothing when the zone is unchanged", () => {
    // Route 53 charges per change and rejects an empty batch, so an unchanged
    // zone has to produce zero changes rather than a no-op batch.
    const current = [set("www.example.com", "A", 300, ["1.1.1.1"])];
    expect(diffToChanges(current, current, zone)).toEqual([]);
  });

  it("emits nothing when only the value ORDER changed", () => {
    const current = [set("www.example.com", "A", 300, ["1.1.1.1", "2.2.2.2"])];
    const next = [set("www.example.com", "A", 300, ["2.2.2.2", "1.1.1.1"])];
    expect(diffToChanges(current, next, zone)).toEqual([]);
  });

  it("a TTL change alone is an UPSERT", () => {
    const current = [set("www.example.com", "A", 300, ["1.1.1.1"])];
    const next = [set("www.example.com", "A", 3600, ["1.1.1.1"])];
    const changes = diffToChanges(current, next, zone);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.ResourceRecordSet.TTL).toBe(3600);
  });

  it("a set absent from next is a DELETE carrying its CURRENT values", () => {
    // Route 53 rejects a DELETE whose values do not match what is stored.
    const current = [set("old.example.com", "A", 300, ["9.9.9.9", "8.8.8.8"])];
    const changes = diffToChanges(current, [], zone);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.Action).toBe("DELETE");
    expect(changes[0]?.ResourceRecordSet.ResourceRecords.map((r) => r.Value)).toEqual(["9.9.9.9", "8.8.8.8"]);
  });

  it("never touches the zone's own SOA or apex NS", () => {
    // Route 53 creates both with the hosted zone and rejects a DELETE of
    // either. A caller who reads a zone and writes it back must not fail on
    // records they never touched.
    const current = [
      set("example.com", "SOA", 900, ["ns-1.awsdns-00.org. awsdns-hostmaster.amazon.com. 1 7200 900 1209600 86400"]),
      set("example.com", "NS", 172800, ["ns-1.awsdns-00.org."]),
      set("www.example.com", "A", 300, ["1.1.1.1"]),
    ];
    // Deleting everything still deletes the real record, and still leaves the
    // two Route 53 owns alone.
    const wiped = diffToChanges(current, [], zone);
    expect(wiped).toHaveLength(1);
    expect(wiped[0]?.Action).toBe("DELETE");
    expect(wiped[0]?.ResourceRecordSet.Name).toBe("www.example.com");

    expect(diffToChanges(current, current, zone)).toEqual([]);

    const changes = diffToChanges(current, [...current, set("new.example.com", "A", 300, ["5.5.5.5"])], zone);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.ResourceRecordSet.Name).toBe("new.example.com");
  });

  it("tolerates a trailing dot on the zone name", () => {
    const current = [set("example.com.", "NS", 172800, ["ns-1.awsdns-00.org."])];
    expect(diffToChanges(current, [], "example.com.")).toEqual([]);
  });

  it("does not protect NS below the apex, which is a real delegation", () => {
    const current = [set("sub.example.com", "NS", 300, ["ns1.other.com"])];
    const changes = diffToChanges(current, [], zone);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.Action).toBe("DELETE");
  });
});
