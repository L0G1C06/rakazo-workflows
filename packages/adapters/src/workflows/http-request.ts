import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import type { WorkflowNodeExecutorContext } from "@rakazo/core";
import { resolveWorkflowValue, WorkflowRetryableError } from "@rakazo/core";
import { Agent, request } from "undici";

const MAX_RESPONSE_BYTES = 128 * 1024;
const BLOCKED_HEADERS = new Set([
  "authorization",
  "api-key",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
]);
const SENSITIVE_PARAMETER =
  /(authorization|auth|(?:api|access)[_-]?key|(?:^|[-_])key(?:$|[-_])|token|secret|password|credential)/i;

type ResolvedAddress = { address: string; family: number };
type WorkflowHttpResponse = {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
};
type WorkflowHttpRequestOptions = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  dispatcher: Agent;
  headersTimeout: number;
  bodyTimeout: number;
  signal: AbortSignal;
};
type WorkflowHttpSender = (
  url: URL,
  options: WorkflowHttpRequestOptions,
) => Promise<WorkflowHttpResponse>;

function ipv4Number(address: string): number | null {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null;
  return parts.reduce((result, part) => (result * 256 + part) >>> 0, 0);
}

function ipv4InRange(address: number, start: string, prefix: number): boolean {
  const startNumber = ipv4Number(start);
  if (startNumber === null) return true;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) === (startNumber & mask);
}

function isPublicIpv4(address: string): boolean {
  const numeric = ipv4Number(address);
  if (numeric === null) return false;
  const blocked: [string, number][] = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  return !blocked.some(([start, prefix]) => ipv4InRange(numeric, start, prefix));
}

function ipv6Number(address: string): bigint | null {
  let normalized = address.toLowerCase().split("%")[0] ?? "";
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const ipv4 = ipv4Number(normalized.slice(lastColon + 1));
    if (ipv4 === null) return null;
    normalized = `${normalized.slice(0, lastColon)}:${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }
  const [left = "", right] = normalized.split("::");
  const leftParts = left ? left.split(":") : [];
  const rightParts = right ? right.split(":") : [];
  const missing = 8 - leftParts.length - rightParts.length;
  if (missing < 0 || (right === undefined && missing !== 0)) return null;
  const parts = [...leftParts, ...Array.from({ length: missing }, () => "0"), ...rightParts];
  if (parts.length !== 8 || parts.some((part) => !/^[\da-f]{1,4}$/.test(part))) return null;
  return parts.reduce((result, part) => (result << 16n) | BigInt(`0x${part}`), 0n);
}

function ipv6InRange(address: bigint, network: bigint, prefix: number): boolean {
  const shift = BigInt(128 - prefix);
  return address >> shift === network >> shift;
}

export function isPublicWorkflowHttpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family !== 6) return false;
  const value = ipv6Number(address);
  if (value === null) return false;
  const ipv4MappedPrefix = BigInt("0xffff") << 32n;
  if (value >> 32n === ipv4MappedPrefix >> 32n)
    return isPublicIpv4(
      `${Number((value >> 24n) & 255n)}.${Number((value >> 16n) & 255n)}.${Number((value >> 8n) & 255n)}.${Number(value & 255n)}`,
    );
  // Only globally routed unicast space is accepted. This excludes loopback, link-local,
  // unique-local, unspecified, multicast, NAT64 and other special-purpose ranges.
  if (!ipv6InRange(value, 0x2000n << 112n, 3)) return false;
  return ![
    [0x2001n << 112n, 23], // IETF protocol assignments
    [(0x2001n << 112n) | (0x0db8n << 96n), 32], // documentation
    [0x2002n << 112n, 16], // 6to4 can embed private IPv4 destinations
    [0x3fffn << 112n, 20], // documentation
  ].some(([network, prefix]) => ipv6InRange(value, network as bigint, prefix as number));
}

export async function resolvePublicWorkflowHttpTarget(
  rawUrl: string,
  resolve: (hostname: string) => Promise<ResolvedAddress[]> = async (hostname) => {
    const result = await dnsLookup(hostname, { all: true, verbatim: true });
    return result.map(({ address, family }) => ({ address, family }));
  },
): Promise<{ url: URL; address: ResolvedAddress }> {
  const url = new URL(rawUrl);
  if (!(url.protocol === "http:" || url.protocol === "https:"))
    throw new Error("HTTP Request only supports http and https URLs");
  if (url.username || url.password) throw new Error("HTTP Request URLs cannot include credentials");
  if (url.port && !["80", "443"].includes(url.port))
    throw new Error("HTTP Request only supports ports 80 and 443");
  url.hash = "";
  if ([...url.searchParams.keys()].some((key) => SENSITIVE_PARAMETER.test(key)))
    throw new Error("HTTP Request URLs cannot include credentials in query parameters");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(host);
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await resolve(host);
  if (
    addresses.length === 0 ||
    addresses.some(({ address }) => !isPublicWorkflowHttpAddress(address))
  )
    throw new Error("HTTP Request target resolves to a non-public address");
  const address = addresses[0];
  if (!address) throw new Error("HTTP Request target could not be resolved");
  return { url, address };
}

async function readLimitedBody(
  body: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    if (signal.aborted) throw signal.reason ?? new Error("HTTP Request timed out");
    const data = Buffer.from(chunk);
    size += data.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("HTTP Request response exceeded 128 KB");
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

export async function executeWorkflowHttpRequest(
  context: WorkflowNodeExecutorContext,
  deps: {
    resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
    send?: WorkflowHttpSender;
  } = {},
) {
  if (context.node.type !== "executor.http_request") throw new Error("Invalid HTTP Request node");
  const config = context.node.config;
  const resolved = resolveWorkflowValue(config, {
    input: context.runInput,
    variables: context.variables,
    predecessorOutputs: context.predecessorOutputs,
  }) as typeof config;
  for (const key of Object.keys(resolved.query)) {
    if (SENSITIVE_PARAMETER.test(key))
      throw new Error("HTTP Request query parameters cannot contain credentials");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(resolved.headers)) {
    if (BLOCKED_HEADERS.has(key.toLowerCase()) || SENSITIVE_PARAMETER.test(key))
      throw new Error(`HTTP Request header ${key} cannot be set directly`);
    headers[key] = value;
  }
  const { url, address } = await resolvePublicWorkflowHttpTarget(resolved.url, deps.resolve);
  for (const [key, value] of Object.entries(resolved.query)) {
    url.searchParams.set(key, value);
  }
  const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
  const controller = new AbortController();
  const abort = () => controller.abort(context.signal.reason);
  context.signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(new Error("HTTP Request timed out")),
    config.timeoutSeconds * 1000,
  );
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family as 4 | 6);
  };
  const dispatcher = new Agent({ connect: { lookup } });
  try {
    const options: WorkflowHttpRequestOptions = {
      method: config.method,
      headers,
      ...(resolved.body === undefined ? {} : { body: JSON.stringify(resolved.body) }),
      ...(resolved.body === undefined || hasContentType
        ? {}
        : { headers: { ...headers, "content-type": "application/json" } }),
      dispatcher,
      headersTimeout: config.timeoutSeconds * 1000,
      bodyTimeout: config.timeoutSeconds * 1000,
      signal: controller.signal,
    };
    const response = deps.send ? await deps.send(url, options) : await request(url, options);
    const body = await readLimitedBody(response.body, controller.signal);
    const text = body.toString("utf8");
    const contentType = response.headers["content-type"];
    let parsedBody: unknown = text;
    if (typeof contentType === "string" && contentType.toLowerCase().includes("json")) {
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = text;
      }
    }
    if (response.statusCode >= 500 && ["GET", "PUT", "DELETE"].includes(config.method))
      throw new WorkflowRetryableError(`HTTP Request returned status ${response.statusCode}`);
    if (response.statusCode >= 400)
      throw new Error(`HTTP Request returned status ${response.statusCode}`);
    return {
      output: {
        statusCode: response.statusCode,
        headers: { ...(typeof contentType === "string" ? { "content-type": contentType } : {}) },
        body: parsedBody,
      },
      logs: [
        {
          level: response.statusCode >= 400 ? ("warning" as const) : ("info" as const),
          message: `HTTP ${config.method} completed with status ${response.statusCode}`,
        },
      ],
    };
  } finally {
    clearTimeout(timeout);
    context.signal.removeEventListener("abort", abort);
    await dispatcher.close();
  }
}
