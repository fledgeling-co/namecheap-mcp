import { XMLParser } from "fast-xml-parser";

/**
 * Namecheap returns XML like:
 *
 *   <ApiResponse Status="OK" xmlns="http://api.namecheap.com/xml.response">
 *     <Errors />
 *     <RequestedCommand>namecheap.domains.check</RequestedCommand>
 *     <CommandResponse Type="namecheap.domains.check">
 *       <DomainCheckResult Domain="example.com" Available="true" .../>
 *     </CommandResponse>
 *     <Server>...</Server>
 *     <GMTTimeDifference>...</GMTTimeDifference>
 *     <ExecutionTime>0.02</ExecutionTime>
 *   </ApiResponse>
 *
 * Attributes are exposed on the `@_` prefix; element text on `#text`.
 * We keep everything as strings and coerce deliberately at the call site so a
 * value like `Available="true"` never silently becomes a boolean we didn't vet.
 */
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  // Elements that can legitimately repeat must always be arrays so callers do
  // not have to branch on "one vs many".
  isArray: (name) =>
    [
      "Error",
      "Warning",
      "Domain",
      "DomainCheckResult",
      "Host",
      "Nameserver",
      "Forward",
      "Product",
      "ProductCategory",
      "ProductType",
      "Price",
      "Whoisguard",
    ].includes(name),
});

export type XmlNode = Record<string, unknown>;

export interface NamecheapEnvelope {
  status: "OK" | "ERROR" | string;
  errors: Array<{ number: string; message: string }>;
  warnings: Array<{ number: string; message: string }>;
  /**
   * The `<CommandResponse>` node itself. Callers address the named result
   * element(s) inside it directly, e.g. `commandResponse["DomainCheckResult"]`
   * or `commandResponse["Paging"]` — it is intentionally NOT unwrapped, because
   * a single CommandResponse can hold several sibling children (a result element
   * plus `<Paging>`, for instance).
   */
  commandResponse: XmlNode | undefined;
  requestedCommand: string | undefined;
  raw: XmlNode;
}

/** Coerce fast-xml-parser output (which may be object | array | string | undefined) into an array. */
export function toArray<T = unknown>(value: unknown): T[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

/** Read an attribute (`@_Name`) off a parsed node as a string, or undefined. */
export function attr(node: unknown, name: string): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const v = (node as XmlNode)[`@_${name}`];
  return v === undefined || v === null ? undefined : String(v);
}

/** Read element text content (`#text`) as a string, or undefined. */
export function text(node: unknown): string | undefined {
  if (node === undefined || node === null) return undefined;
  if (typeof node === "string") return node;
  if (typeof node === "object") {
    const t = (node as XmlNode)["#text"];
    return t === undefined || t === null ? undefined : String(t);
  }
  return String(node);
}

/** Interpret Namecheap's stringly-typed booleans ("true"/"1"/"yes"/"enabled"). */
export function toBool(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ["true", "1", "yes", "enabled"].includes(value.trim().toLowerCase());
}

/**
 * Parse a raw Namecheap XML body into a normalised envelope.
 * Throws {@link XmlParseError} when the payload is not a well-formed ApiResponse
 * (e.g. an HTML error page, a Cloudflare challenge, or truncated XML).
 */
export function parseEnvelope(xml: string): NamecheapEnvelope {
  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch (cause) {
    throw new XmlParseError("Namecheap returned a body that is not valid XML.", xml, cause);
  }

  const api = doc["ApiResponse"] as XmlNode | undefined;
  if (!api || typeof api !== "object") {
    throw new XmlParseError(
      "Namecheap response is missing the <ApiResponse> root element.",
      xml,
    );
  }

  const errorsNode = api["Errors"] as XmlNode | undefined;
  const errors = toArray(errorsNode?.["Error"]).map((e) => ({
    number: attr(e, "Number") ?? "",
    message: text(e) ?? "Unknown Namecheap error",
  }));

  const warningsNode = api["Warnings"] as XmlNode | undefined;
  const warnings = toArray(warningsNode?.["Warning"]).map((w) => ({
    number: attr(w, "Number") ?? "",
    message: text(w) ?? "",
  }));

  // Return the CommandResponse node as-is (do NOT unwrap to a single inner
  // element): it can carry several sibling children — a named *Result element
  // plus <Paging>, <Server> siblings live on the parent — and every client
  // method addresses those children by name (cr["DomainGetListResult"],
  // cr["Paging"], ...).
  const commandResponse = api["CommandResponse"] as XmlNode | undefined;

  return {
    status: attr(api, "Status") ?? "UNKNOWN",
    errors,
    warnings,
    commandResponse,
    requestedCommand: text(api["RequestedCommand"]),
    raw: api,
  };
}

export class XmlParseError extends Error {
  override readonly name = "XmlParseError";
  readonly bodyPreview: string;
  constructor(message: string, body: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    // Keep a short, non-sensitive preview to aid debugging without dumping
    // an entire (possibly large) upstream body into logs.
    this.bodyPreview = body.slice(0, 300);
  }
}
