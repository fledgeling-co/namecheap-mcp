import { describe, expect, it } from "vitest";
import { describeGodaddy, loadGodaddyAccounts } from "../src/config-godaddy.js";
import { NamecheapConfigError } from "../src/errors.js";

const SECRET = "gd_pat_supersecretvalue";

describe("nothing configured", () => {
  it("is a server without GoDaddy, not an error", () => {
    expect(loadGodaddyAccounts({})).toEqual([]);
  });
});

describe("single-account shorthand", () => {
  it("labels it default and defaults the environment to production", () => {
    expect(loadGodaddyAccounts({ GODADDY_PAT: SECRET })).toEqual([
      { label: "default", pat: SECRET, environment: "godaddy" },
    ]);
  });

  it("accepts an explicit environment", () => {
    expect(loadGodaddyAccounts({ GODADDY_PAT: SECRET, GODADDY_ENVIRONMENT: "ote-godaddy" })[0]?.environment).toBe(
      "ote-godaddy",
    );
  });

  it("rejects an unknown environment by name", () => {
    expect(() => loadGodaddyAccounts({ GODADDY_PAT: SECRET, GODADDY_ENVIRONMENT: "prod" })).toThrow(/not one of/);
  });
});

describe("multi-account", () => {
  const many = JSON.stringify({
    work: { pat: "pat_work", environment: "godaddy" },
    personal: { pat: "pat_personal" },
  });

  it("reads every account and defaults the environment per entry", () => {
    expect(loadGodaddyAccounts({ GODADDY_ACCOUNTS: many })).toEqual([
      { label: "work", pat: "pat_work", environment: "godaddy" },
      { label: "personal", pat: "pat_personal", environment: "godaddy" },
    ]);
  });

  it("takes precedence over the shorthand", () => {
    const a = loadGodaddyAccounts({ GODADDY_ACCOUNTS: many, GODADDY_PAT: SECRET });
    expect(a.map((x) => x.label)).toEqual(["work", "personal"]);
  });
});

describe("errors name the label and never the token", () => {
  // An error message is the easiest way to get a personal access token into a
  // log file. Every one of these asserts the secret is absent.
  const noSecret = (fn: () => unknown): Error => {
    try {
      fn();
    } catch (e) {
      const err = e as Error;
      expect(err).toBeInstanceOf(NamecheapConfigError);
      expect(err.message).not.toContain(SECRET);
      return err;
    }
    throw new Error("expected a throw");
  };

  it("on invalid JSON", () => {
    const e = noSecret(() => loadGodaddyAccounts({ GODADDY_ACCOUNTS: `{"work": {"pat": "${SECRET}"` }));
    expect(e.message).toContain("not valid JSON");
  });

  it("on invalid JSON that V8 quotes back", () => {
    // The case the first test missed. A truncated document produces a
    // position-only error, but an unquoted value makes V8 echo a slice of the
    // input: `Unexpected token 'g', "{"pat": gd_pat_sup"... is not valid JSON`.
    // Including the parse error at all put the token in a startup log line.
    const e = noSecret(() => loadGodaddyAccounts({ GODADDY_ACCOUNTS: `{"work": {"pat": ${SECRET}}}` }));
    expect(e.message).toContain("not valid JSON");
    expect(e.message).not.toContain("Unexpected token");
    expect(e.message).not.toContain(SECRET.slice(0, 8));
  });

  it("on an array instead of an object", () => {
    const e = noSecret(() => loadGodaddyAccounts({ GODADDY_ACCOUNTS: `[{"pat":"${SECRET}"}]` }));
    expect(e.message).toContain("keyed by account label");
  });

  it("on an entry missing its pat", () => {
    const e = noSecret(() =>
      loadGodaddyAccounts({ GODADDY_ACCOUNTS: JSON.stringify({ work: { pat: SECRET }, broken: {} }) }),
    );
    expect(e.message).toContain('"broken"');
    expect(e.message).toContain('no "pat"');
  });

  it("on an entry with a bad environment", () => {
    const e = noSecret(() =>
      loadGodaddyAccounts({ GODADDY_ACCOUNTS: JSON.stringify({ work: { pat: SECRET, environment: "live" } }) }),
    );
    expect(e.message).toContain('"work"');
    expect(e.message).toContain("live");
  });

  it("on an entry that is not an object", () => {
    const e = noSecret(() => loadGodaddyAccounts({ GODADDY_ACCOUNTS: JSON.stringify({ work: SECRET }) }));
    expect(e.message).toContain('"work"');
  });

  it("on an empty object, which is probably a mistake", () => {
    expect(() => loadGodaddyAccounts({ GODADDY_ACCOUNTS: "{}" })).toThrow(/empty object/);
  });
});

describe("describeGodaddy", () => {
  it("says off when there is nothing", () => {
    expect(describeGodaddy([])).toBe("godaddy=off");
  });

  it("lists labels and environments, never tokens", () => {
    const s = describeGodaddy([
      { label: "work", pat: SECRET, environment: "godaddy" },
      { label: "ote", pat: SECRET, environment: "ote-godaddy" },
    ]);
    expect(s).toBe("godaddy=work@godaddy,ote@ote-godaddy");
    expect(s).not.toContain(SECRET);
  });
});
