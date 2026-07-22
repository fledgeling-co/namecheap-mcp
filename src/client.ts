import type { NamecheapConfig } from "./config.js";
import { NamecheapApiError } from "./errors.js";
import { attr, parseEnvelope, text, toArray, toBool, type XmlNode } from "./xml.js";
import { type DnsRecord, DEFAULT_MX_PREF, DEFAULT_TTL, inferEmailType, splitDomain } from "./dns.js";

type ParamValue = string | number | undefined;
export type Params = Record<string, ParamValue>;

/**
 * Minimal sliding-window rate limiter. Namecheap's documented ceiling is
 * 50/min, 700/hr, 8000/day across the whole key (per the API FAQ). We softly
 * enforce the per-minute limit by delaying (not failing) calls that would breach
 * it, which keeps bursts of tool calls from tripping a hard block.
 */
class RateLimiter {
  private readonly hits: number[] = [];
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  async acquire(): Promise<void> {
    const now = Date.now();
    while (this.hits.length > 0 && now - this.hits[0]! >= this.windowMs) this.hits.shift();
    if (this.hits.length >= this.max) {
      const waitMs = this.windowMs - (now - this.hits[0]!) + 5;
      await new Promise((r) => setTimeout(r, waitMs));
      return this.acquire();
    }
    this.hits.push(Date.now());
  }
}

// ---- Normalised return shapes -------------------------------------------------

export interface DomainAvailability {
  domain: string;
  available: boolean;
  isPremium: boolean;
  premiumRegistrationPrice?: string;
  premiumRenewalPrice?: string;
  premiumTransferPrice?: string;
  premiumRestorePrice?: string;
  icannFee?: string;
  eapFee?: string;
  errorNo?: string;
  description?: string;
}

export interface DomainListItem {
  id?: string;
  name: string;
  created?: string;
  expires?: string;
  isExpired: boolean;
  isLocked: boolean;
  autoRenew: boolean;
  whoisGuard?: string;
  isPremium: boolean;
  isOurDns: boolean;
}

export interface Paging {
  totalItems?: number;
  currentPage?: number;
  pageSize?: number;
}

export interface DomainInfo {
  domainName: string;
  status?: string;
  isPremium: boolean;
  createdDate?: string;
  expiredDate?: string;
  whoisguardEnabled?: boolean;
  dnsProvider?: string;
  isUsingOurDns: boolean;
  nameservers: string[];
}

export interface RegisterContact {
  firstName: string;
  lastName: string;
  address1: string;
  address2?: string;
  city: string;
  stateProvince: string;
  postalCode: string;
  country: string;
  phone: string;
  emailAddress: string;
  organizationName?: string;
}

export interface RegisterDomainParams {
  domain: string;
  years: number;
  contact: RegisterContact;
  contacts?: Partial<Record<"registrant" | "tech" | "admin" | "auxBilling", RegisterContact>>;
  nameservers?: string[];
  enablePrivacy?: boolean;
  promotionCode?: string;
  extendedAttributes?: Record<string, string>;
}

export class NamecheapClient {
  private readonly limiter = new RateLimiter(45, 60_000); // slightly under 50/min for safety margin

  constructor(
    private readonly config: NamecheapConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get sandbox(): boolean {
    return this.config.sandbox;
  }

  // ---- Transport --------------------------------------------------------------

  /**
   * Execute a Namecheap command. Sends the 5 global params + `params` as a
   * form-encoded POST (POST keeps the API key out of any URL logging and lifts
   * the >10-host URL-length limit for setHosts). Returns the unwrapped
   * CommandResponse element. Throws {@link NamecheapApiError} on Status="ERROR"
   * or a non-2xx / malformed transport response.
   */
  async request(command: string, params: Params = {}): Promise<XmlNode | undefined> {
    await this.limiter.acquire();

    const body = new URLSearchParams();
    body.set("ApiUser", this.config.apiUser);
    body.set("ApiKey", this.config.apiKey);
    body.set("UserName", this.config.userName);
    body.set("ClientIp", this.config.clientIp);
    body.set("Command", command);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && `${v}` !== "") body.set(k, `${v}`);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.config.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/xml, application/xml",
        },
        body: body.toString(),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      const isTimeout = cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
      throw new NamecheapApiError([], {
        code: isTimeout ? "transport.timeout" : "transport.network",
        message: isTimeout
          ? `Namecheap request timed out after ${this.config.timeoutMs}ms (${command}).`
          : `Network error calling Namecheap (${command}): ${reason}`,
      });
    }

    const raw = await res.text();
    if (!res.ok) {
      throw new NamecheapApiError([], {
        code: `transport.http.${res.status}`,
        message: `Namecheap returned HTTP ${res.status} for ${command}. Body preview: ${raw.slice(0, 200)}`,
      });
    }

    const envelope = parseEnvelope(raw);
    if (envelope.status !== "OK") {
      throw new NamecheapApiError(envelope.errors.length > 0 ? envelope.errors : [{ number: "", message: raw.slice(0, 200) }]);
    }
    return envelope.commandResponse;
  }

  // ---- Domains: discovery -----------------------------------------------------

  async checkDomains(domains: string[]): Promise<DomainAvailability[]> {
    const cr = await this.request("namecheap.domains.check", { DomainList: domains.join(",") });
    return toArray(cr?.["DomainCheckResult"] ?? cr).map((r): DomainAvailability => ({
      domain: attr(r, "Domain") ?? "",
      available: toBool(attr(r, "Available")),
      isPremium: toBool(attr(r, "IsPremiumName")),
      premiumRegistrationPrice: attr(r, "PremiumRegistrationPrice"),
      premiumRenewalPrice: attr(r, "PremiumRenewalPrice"),
      premiumTransferPrice: attr(r, "PremiumTransferPrice"),
      premiumRestorePrice: attr(r, "PremiumRestorePrice"),
      icannFee: attr(r, "IcannFee"),
      eapFee: attr(r, "EapFee"),
      errorNo: attr(r, "ErrorNo"),
      description: attr(r, "Description"),
    }));
  }

  async getPricingRaw(params: {
    productType: string;
    productCategory?: string;
    actionName?: string;
    productName?: string;
    promotionCode?: string;
  }): Promise<XmlNode | undefined> {
    const cr = await this.request("namecheap.users.getPricing", {
      ProductType: params.productType,
      ProductCategory: params.productCategory,
      ActionName: params.actionName,
      ProductName: params.productName,
      PromotionCode: params.promotionCode,
    });
    return cr?.["UserGetPricingResult"] as XmlNode | undefined;
  }

  // ---- Domains: portfolio -----------------------------------------------------

  async getDomainList(params: {
    listType?: string;
    searchTerm?: string;
    page?: number;
    pageSize?: number;
    sortBy?: string;
  }): Promise<{ domains: DomainListItem[]; paging: Paging }> {
    const cr = await this.request("namecheap.domains.getList", {
      ListType: params.listType,
      SearchTerm: params.searchTerm,
      Page: params.page,
      PageSize: params.pageSize,
      SortBy: params.sortBy,
    });
    const listResult = cr?.["DomainGetListResult"] as XmlNode | undefined;
    const domains = toArray(listResult?.["Domain"]).map((d): DomainListItem => ({
      id: attr(d, "ID"),
      name: attr(d, "Name") ?? "",
      created: attr(d, "Created"),
      expires: attr(d, "Expires"),
      isExpired: toBool(attr(d, "IsExpired")),
      isLocked: toBool(attr(d, "IsLocked")),
      autoRenew: toBool(attr(d, "AutoRenew")),
      whoisGuard: attr(d, "WhoisGuard"),
      isPremium: toBool(attr(d, "IsPremium")),
      isOurDns: toBool(attr(d, "IsOurDNS")),
    }));
    const pagingNode = cr?.["Paging"] as XmlNode | undefined;
    const paging: Paging = {
      totalItems: numOrUndef(text(pagingNode?.["TotalItems"])),
      currentPage: numOrUndef(text(pagingNode?.["CurrentPage"])),
      pageSize: numOrUndef(text(pagingNode?.["PageSize"])),
    };
    return { domains, paging };
  }

  async getDomainInfo(domain: string): Promise<DomainInfo> {
    const cr = await this.request("namecheap.domains.getInfo", { DomainName: domain });
    const r = cr?.["DomainGetInfoResult"] as XmlNode | undefined;
    const details = r?.["DomainDetails"] as XmlNode | undefined;
    const dns = r?.["DnsDetails"] as XmlNode | undefined;
    const wg = r?.["Whoisguard"] as XmlNode | undefined;
    return {
      domainName: attr(r, "DomainName") ?? domain,
      status: attr(r, "Status"),
      isPremium: toBool(attr(r, "IsPremium")),
      createdDate: text(details?.["CreatedDate"]),
      expiredDate: text(details?.["ExpiredDate"]),
      whoisguardEnabled: wg ? toBool(attr(wg, "Enabled")) : undefined,
      dnsProvider: attr(dns, "ProviderType"),
      isUsingOurDns: toBool(attr(dns, "IsUsingOurDNS")),
      nameservers: toArray(dns?.["Nameserver"]).map((n) => text(n) ?? "").filter(Boolean),
    };
  }

  async getRegistrarLock(domain: string): Promise<{ locked: boolean; status?: string }> {
    const cr = await this.request("namecheap.domains.getRegistrarLock", { DomainName: domain });
    const r = cr?.["DomainGetRegistrarLockResult"] as XmlNode | undefined;
    const status = attr(r, "RegistrarLockStatus");
    return { locked: toBool(status), status };
  }

  async setRegistrarLock(domain: string, action: "LOCK" | "UNLOCK"): Promise<{ success: boolean }> {
    const cr = await this.request("namecheap.domains.setRegistrarLock", { DomainName: domain, LockAction: action });
    const r = cr?.["DomainSetRegistrarLockResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "IsSuccess")) };
  }

  // ---- Domains: lifecycle -----------------------------------------------------

  async registerDomain(p: RegisterDomainParams): Promise<Record<string, string | undefined>> {
    const params: Params = {
      DomainName: p.domain,
      Years: p.years,
      PromotionCode: p.promotionCode,
      ...(p.nameservers && p.nameservers.length > 0 ? { Nameservers: p.nameservers.join(",") } : {}),
      ...(p.enablePrivacy ? { AddFreeWhoisguard: "yes", WGEnabled: "yes" } : {}),
      ...expandContacts(p.contact, p.contacts),
      ...(p.extendedAttributes ?? {}),
    };
    const cr = await this.request("namecheap.domains.create", params);
    const r = cr?.["DomainCreateResult"] as XmlNode | undefined;
    return {
      domain: attr(r, "Domain"),
      registered: attr(r, "Registered"),
      chargedAmount: attr(r, "ChargedAmount"),
      domainId: attr(r, "DomainID"),
      orderId: attr(r, "OrderID"),
      transactionId: attr(r, "TransactionID"),
      whoisguardEnable: attr(r, "WhoisguardEnable"),
    };
  }

  async renewDomain(domain: string, years: number, promotionCode?: string): Promise<Record<string, string | undefined>> {
    const cr = await this.request("namecheap.domains.renew", {
      DomainName: domain,
      Years: years,
      PromotionCode: promotionCode,
    });
    const r = cr?.["DomainRenewResult"] as XmlNode | undefined;
    const details = r?.["DomainDetails"] as XmlNode | undefined;
    return {
      domainName: attr(r, "DomainName") ?? domain,
      renewed: attr(r, "Renew"),
      chargedAmount: attr(r, "ChargedAmount"),
      orderId: attr(r, "OrderID"),
      transactionId: attr(r, "TransactionID"),
      expiredDate: text(details?.["ExpiredDate"]),
    };
  }

  async reactivateDomain(domain: string, promotionCode?: string): Promise<Record<string, string | undefined>> {
    const cr = await this.request("namecheap.domains.reactivate", {
      DomainName: domain,
      PromotionCode: promotionCode,
    });
    const r = cr?.["DomainReactivateResult"] as XmlNode | undefined;
    return {
      domain: attr(r, "Domain") ?? domain,
      success: attr(r, "IsSuccess"),
      chargedAmount: attr(r, "ChargedAmount"),
      orderId: attr(r, "OrderID"),
      transactionId: attr(r, "TransactionID"),
    };
  }

  // ---- DNS: hosts -------------------------------------------------------------

  async getHosts(domain: string): Promise<{ records: DnsRecord[]; isUsingOurDns: boolean }> {
    const { sld, tld } = splitDomain(domain);
    const cr = await this.request("namecheap.domains.dns.getHosts", { SLD: sld, TLD: tld });
    const r = cr?.["DomainDNSGetHostsResult"] as XmlNode | undefined;
    // The live API emits lowercase <host> elements; the docs show <Host>.
    // Accept both — this asymmetry is real and load-bearing (a miss here reads
    // as an empty zone and would poison read-modify-write edits).
    const hosts = [...toArray(r?.["Host"]), ...toArray(r?.["host"])];
    const records = hosts.map((h): DnsRecord => ({
      id: attr(h, "HostId"),
      name: attr(h, "Name") ?? "@",
      type: (attr(h, "Type") ?? "A") as DnsRecord["type"],
      address: attr(h, "Address") ?? "",
      mxPref: numOrUndef(attr(h, "MXPref")),
      ttl: numOrUndef(attr(h, "TTL")),
    }));
    return { records, isUsingOurDns: toBool(attr(r, "IsUsingOurDNS")) };
  }

  async setHosts(domain: string, records: DnsRecord[]): Promise<{ success: boolean }> {
    const { sld, tld } = splitDomain(domain);
    const params: Params = { SLD: sld, TLD: tld };
    records.forEach((rec, i) => {
      const n = i + 1;
      params[`HostName${n}`] = rec.name;
      params[`RecordType${n}`] = rec.type;
      params[`Address${n}`] = rec.address;
      params[`TTL${n}`] = rec.ttl ?? DEFAULT_TTL;
      if (rec.type === "MX") params[`MXPref${n}`] = rec.mxPref ?? DEFAULT_MX_PREF;
      else if (rec.mxPref !== undefined) params[`MXPref${n}`] = rec.mxPref;
    });
    const emailType = inferEmailType(records);
    if (emailType) params["EmailType"] = emailType;
    const cr = await this.request("namecheap.domains.dns.setHosts", params);
    const r = cr?.["DomainDNSSetHostsResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "IsSuccess")) };
  }

  // ---- DNS: nameservers -------------------------------------------------------

  async getNameservers(domain: string): Promise<{ nameservers: string[]; isUsingOurDns: boolean; isPremiumDns: boolean }> {
    const { sld, tld } = splitDomain(domain);
    const cr = await this.request("namecheap.domains.dns.getList", { SLD: sld, TLD: tld });
    const r = cr?.["DomainDNSGetListResult"] as XmlNode | undefined;
    return {
      nameservers: toArray(r?.["Nameserver"]).map((n) => text(n) ?? "").filter(Boolean),
      isUsingOurDns: toBool(attr(r, "IsUsingOurDNS")),
      isPremiumDns: toBool(attr(r, "IsPremiumDNS")),
    };
  }

  async setCustomNameservers(domain: string, nameservers: string[]): Promise<{ success: boolean }> {
    const { sld, tld } = splitDomain(domain);
    const cr = await this.request("namecheap.domains.dns.setCustom", {
      SLD: sld,
      TLD: tld,
      Nameservers: nameservers.join(","),
    });
    const r = cr?.["DomainDNSSetCustomResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "Updated")) || toBool(attr(r, "IsSuccess")) };
  }

  async setDefaultNameservers(domain: string): Promise<{ success: boolean }> {
    const { sld, tld } = splitDomain(domain);
    const cr = await this.request("namecheap.domains.dns.setDefault", { SLD: sld, TLD: tld });
    const r = cr?.["DomainDNSSetDefaultResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "Updated")) || toBool(attr(r, "IsSuccess")) };
  }

  // ---- Email forwarding -------------------------------------------------------

  async getEmailForwarding(domain: string): Promise<{ forwards: Array<{ mailbox: string; forwardTo: string }> }> {
    const cr = await this.request("namecheap.domains.dns.getEmailForwarding", { DomainName: domain });
    const r = cr?.["DomainDNSGetEmailForwardingResult"] as XmlNode | undefined;
    const forwards = toArray(r?.["Forward"]).map((f) => ({
      mailbox: attr(f, "mailboxname") ?? attr(f, "MailBoxName") ?? "",
      forwardTo: text(f) ?? "",
    }));
    return { forwards };
  }

  async setEmailForwarding(
    domain: string,
    forwards: Array<{ mailbox: string; forwardTo: string }>,
  ): Promise<{ success: boolean }> {
    const params: Params = { DomainName: domain };
    forwards.forEach((f, i) => {
      const n = i + 1;
      params[`MailBox${n}`] = f.mailbox;
      params[`ForwardTo${n}`] = f.forwardTo;
    });
    const cr = await this.request("namecheap.domains.dns.setEmailForwarding", params);
    const r = cr?.["DomainDNSSetEmailForwardingResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "IsSuccess")) };
  }

  // ---- Transfers --------------------------------------------------------------

  async createTransfer(p: {
    domain: string;
    years: number;
    eppCode?: string;
    promotionCode?: string;
    enablePrivacy?: boolean;
  }): Promise<Record<string, string | undefined>> {
    const cr = await this.request("namecheap.domains.transfer.create", {
      DomainName: p.domain,
      Years: p.years,
      EPPCode: p.eppCode,
      PromotionCode: p.promotionCode,
      ...(p.enablePrivacy ? { AddFreeWhoisguard: "yes", WGEnable: "yes" } : {}),
    });
    const r = cr?.["DomainTransferCreateResult"] as XmlNode | undefined;
    return {
      domainName: attr(r, "DomainName") ?? p.domain,
      transfer: attr(r, "Transfer"),
      transferId: attr(r, "TransferID"),
      statusId: attr(r, "StatusID"),
      statusCode: attr(r, "StatusCode"),
      orderId: attr(r, "OrderID"),
      transactionId: attr(r, "TransactionID"),
      chargedAmount: attr(r, "ChargedAmount"),
    };
  }

  async getTransferStatus(transferId: string): Promise<{ transferId: string; status?: string; statusId?: string }> {
    const cr = await this.request("namecheap.domains.transfer.getStatus", { TransferID: transferId });
    const r = cr?.["DomainTransferGetStatusResult"] as XmlNode | undefined;
    return {
      transferId: attr(r, "TransferID") ?? transferId,
      status: attr(r, "Status") ?? text(r),
      statusId: attr(r, "StatusID"),
    };
  }

  // ---- Account ----------------------------------------------------------------

  async getBalances(): Promise<Record<string, string | undefined>> {
    const cr = await this.request("namecheap.users.getBalances");
    const r = cr?.["UserGetBalancesResult"] as XmlNode | undefined;
    return {
      currency: attr(r, "Currency"),
      availableBalance: attr(r, "AvailableBalance"),
      accountBalance: attr(r, "AccountBalance"),
      earnedAmount: attr(r, "EarnedAmount"),
      withdrawableAmount: attr(r, "WithdrawableAmount"),
      fundsRequiredForAutoRenew: attr(r, "FundsRequiredForAutoRenew"),
    };
  }

  // ---- Domain privacy (WhoisGuard) --------------------------------------------

  async getWhoisguardList(params: { listType?: string; page?: number; pageSize?: number } = {}): Promise<
    Array<Record<string, string | undefined>>
  > {
    const cr = await this.request("namecheap.whoisguard.getList", {
      ListType: params.listType,
      Page: params.page,
      PageSize: params.pageSize,
    });
    const r = cr?.["WhoisguardGetListResult"] as XmlNode | undefined;
    return toArray(r?.["Whoisguard"]).map((w) => ({
      id: attr(w, "ID"),
      domainName: attr(w, "DomainName"),
      created: attr(w, "Created"),
      expires: attr(w, "Expires"),
      status: attr(w, "Status"),
      emailDetails: attr(w, "EmailDetails"),
    }));
  }

  async enableWhoisguard(whoisguardId: string, forwardedToEmail: string): Promise<{ success: boolean }> {
    const cr = await this.request("namecheap.whoisguard.enable", {
      WhoisguardID: whoisguardId,
      ForwardedToEmail: forwardedToEmail,
    });
    const r = cr?.["WhoisguardEnableResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "IsSuccess")) };
  }

  async disableWhoisguard(whoisguardId: string): Promise<{ success: boolean }> {
    const cr = await this.request("namecheap.whoisguard.disable", { WhoisguardID: whoisguardId });
    const r = cr?.["WhoisguardDisableResult"] as XmlNode | undefined;
    return { success: toBool(attr(r, "IsSuccess")) };
  }
}

// ---- helpers ------------------------------------------------------------------

function numOrUndef(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const CONTACT_PREFIXES = ["Registrant", "Tech", "Admin", "AuxBilling"] as const;

/**
 * Expand a single contact (with optional per-role overrides) into the flat,
 * prefixed field set Namecheap's create command expects
 * (RegistrantFirstName, TechFirstName, AdminFirstName, AuxBillingFirstName, ...).
 */
function expandContacts(
  base: RegisterContact,
  overrides?: RegisterDomainParams["contacts"],
): Params {
  const out: Params = {};
  const roleKey = { Registrant: "registrant", Tech: "tech", Admin: "admin", AuxBilling: "auxBilling" } as const;
  for (const prefix of CONTACT_PREFIXES) {
    const c = overrides?.[roleKey[prefix]] ?? base;
    out[`${prefix}FirstName`] = c.firstName;
    out[`${prefix}LastName`] = c.lastName;
    out[`${prefix}Address1`] = c.address1;
    if (c.address2) out[`${prefix}Address2`] = c.address2;
    out[`${prefix}City`] = c.city;
    out[`${prefix}StateProvince`] = c.stateProvince;
    out[`${prefix}PostalCode`] = c.postalCode;
    out[`${prefix}Country`] = c.country;
    out[`${prefix}Phone`] = c.phone;
    out[`${prefix}EmailAddress`] = c.emailAddress;
    if (c.organizationName) out[`${prefix}OrganizationName`] = c.organizationName;
  }
  return out;
}
