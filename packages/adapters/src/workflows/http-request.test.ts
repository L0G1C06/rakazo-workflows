import { WorkflowNodeSchema } from "@rakazo/contracts";
import { WorkflowRetryableError } from "@rakazo/core";
import { expect, it } from "vitest";
import {
  executeWorkflowHttpRequest,
  isPublicWorkflowHttpAddress,
  resolvePublicWorkflowHttpTarget,
} from "./http-request.js";

it("rejects loopback, private, link-local, metadata and reserved IP ranges", () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.20.0.1",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.2",
    "224.0.0.1",
    "::1",
    "fe80::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "2001:db8::1",
    "2002:0808:0808::1",
  ])
    expect(isPublicWorkflowHttpAddress(address), address).toBe(false);
});

it("allows public unicast addresses and pins a hostname to its validated DNS answer", async () => {
  expect(isPublicWorkflowHttpAddress("8.8.8.8")).toBe(true);
  expect(isPublicWorkflowHttpAddress("2001:4860:4860::8888")).toBe(true);
  await expect(
    resolvePublicWorkflowHttpTarget("https://example.test/path", async (hostname) => {
      expect(hostname).toBe("example.test");
      return [{ address: "93.184.216.34", family: 4 }];
    }),
  ).resolves.toMatchObject({
    url: new URL("https://example.test/path"),
    address: { address: "93.184.216.34", family: 4 },
  });
});

it("rejects a hostname if any DNS answer is private and does not follow redirects", async () => {
  await expect(
    resolvePublicWorkflowHttpTarget("https://example.test", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]),
  ).rejects.toThrow("non-public address");
  await expect(resolvePublicWorkflowHttpTarget("http://127.0.0.1")).rejects.toThrow(
    "non-public address",
  );
  await expect(resolvePublicWorkflowHttpTarget("https://example.test:8443")).rejects.toThrow(
    "ports 80 and 443",
  );
});

it("sends a resolved HTTP request with configured data and returns parsed JSON", async () => {
  const node = WorkflowNodeSchema.parse({
    id: "request",
    type: "executor.http_request",
    config: {
      method: "POST",
      url: "https://example.test/items",
      headers: { "x-client": "workflow" },
      query: { source: "{{inputs.source}}" },
      body: { name: "{{inputs.name}}" },
      timeoutSeconds: 4,
    },
  });
  let sent: { url: URL; method: string; headers: Record<string, string>; body: string } | undefined;
  const result = await executeWorkflowHttpRequest(
    {
      node,
      runInput: { source: "studio", name: "build" },
      variables: {},
      predecessorOutputs: new Map(),
      workflow: { id: "workflow", runId: "run", version: 1, triggerSource: "manual" },
      signal: new AbortController().signal,
    },
    {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      send: async (rawUrl, options) => {
        sent = {
          url: rawUrl,
          method: options.method,
          headers: options.headers,
          body: options.body ?? "",
        };
        return {
          statusCode: 201,
          headers: { "content-type": "application/json" },
          body: (async function* () {
            yield Buffer.from(JSON.stringify({ created: true }));
          })(),
        };
      },
    },
  );
  expect(sent).toMatchObject({
    url: new URL("https://example.test/items?source=studio"),
    method: "POST",
    headers: { "x-client": "workflow", "content-type": "application/json" },
    body: JSON.stringify({ name: "build" }),
  });
  expect(result.output).toMatchObject({ statusCode: 201, body: { created: true } });
});

it("does not persist credentials in HTTP headers or URL parameters and marks safe 5xx retryable", async () => {
  const base = {
    id: "request",
    type: "executor.http_request" as const,
    config: { method: "GET" as const, url: "https://example.test", timeoutSeconds: 4 },
  };
  const context = (config: Record<string, unknown>) => ({
    node: WorkflowNodeSchema.parse({ ...base, config }),
    runInput: {},
    variables: {},
    predecessorOutputs: new Map<string, Record<string, unknown>>(),
    workflow: { id: "workflow", runId: "run", version: 1, triggerSource: "manual" },
    signal: new AbortController().signal,
  });
  await expect(
    executeWorkflowHttpRequest(
      context({ ...base.config, url: "https://example.test/?access_token=x" }),
    ),
  ).rejects.toThrow("credentials in query parameters");
  await expect(
    executeWorkflowHttpRequest(context({ ...base.config, headers: { "x-api-key": "secret" } }), {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    }),
  ).rejects.toThrow("cannot be set directly");
  await expect(
    executeWorkflowHttpRequest(context(base.config), {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      send: async () => ({
        statusCode: 503,
        headers: {},
        body: (async function* () {})(),
      }),
    }),
  ).rejects.toBeInstanceOf(WorkflowRetryableError);
});
