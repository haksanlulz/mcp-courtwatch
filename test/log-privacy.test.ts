import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { format } from "node:util";

// The planted phone is in the fictional 555-01xx range; it is built from parts so a phone-shape leak scanner does not flag this file itself.
const PERSONAL = [
  "Plantedname Zzyxq", ["+1", "555", "010", "4477"].join(" "), "planted.zzyxq@example.invalid",
  "4477 Plantedname Ave", "PLANTED-BODY-7c1e",
];
const SECRET = "sk-PLANTED-0000-not-a-real-key";
const INPUT = [...PERSONAL, SECRET].join("; ");
const SETTINGS = [
  "COURTWATCH_THROTTLE_MS", "COURTWATCH_COURT_WALK_PAGES",
  "CL_HTTP_ATTEMPTS", "CL_CACHE_TTL_MS", "CL_CACHE_MAX",
];
let writes: string[];
let client: Client | undefined;
let server: { close(): Promise<void> } | undefined;
let fetchMock: ReturnType<typeof vi.fn>;

function assertPrivate() {
  const logs = writes.join("").toLowerCase();
  for (const value of [...PERSONAL, SECRET]) expect(logs).not.toContain(value.toLowerCase());
  expect(logs.replace(/[^a-z0-9]/g, "")).not.toContain("15550104477");
}

beforeEach(() => {
  writes = [];
  // Vitest replaces console with its own reporter transport, bypassing the
  // process streams, so intercept its console methods as well.
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => writes.push(format(...args)));
  }
  // InMemoryTransport carries protocol replies separately. Capture the real
  // diagnostic streams, including console output and direct stream writes.
  for (const stream of [process.stderr, process.stdout]) {
    vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => {
      writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    }) as typeof stream.write);
  }
  for (const setting of SETTINGS) vi.stubEnv(setting, "0");
  vi.stubEnv("COURTWATCH_COURT_WALK_PAGES", "1");
  vi.stubEnv("CL_HTTP_ATTEMPTS", "1");
  vi.stubEnv("CL_CACHE_MAX", "1");
  vi.stubEnv("COURTLISTENER_API_TOKEN", SECRET);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.resetModules();
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("ALL-5 log privacy", () => {
  it.each(SETTINGS)("invalid %s warns without logging personal data or tokens", async (setting) => {
    vi.stubEnv(setting, INPUT);
    await import("../server.js");
    expect(writes.join("")).toContain(setting);
    assertPrivate();
  });

  // One field at a time: these are all strings intended for names, case
  // numbers, queries or document text. Dates, enums, court IDs and opaque
  // pagination cursors are constrained metadata, not personal-text inputs.
  const fields: [string, string, Record<string, unknown>][] = [
    ["opinion_search", "q", {}],
    ["docket_lookup", "q", {}],
    ["docket_lookup", "docket_number", {}],
    ["court_list", "q", {}],
    ["case_detail", "find", { id: 1, type: "opinion" }],
    ["citation_lookup", "text", {}],
    ["oral_arguments", "q", {}],
    ["judge_lookup", "name_first", {}],
    ["judge_lookup", "name_last", {}],
  ];

  it.each(fields)("%s.%s keeps successful and failed calls out of logs", async (name, field, base) => {
    const { createServer, clearClCache, __test } = await import("../server.js");
    server = createServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "privacy-test", version: "1" }, { capabilities: {} });
    await Promise.all([client.connect(ct), (server as ReturnType<typeof createServer>).connect(st)]);
    const args = { ...base, [field]: INPUT };
    const body = name === "citation_lookup" ? [] : name === "case_detail"
      ? { id: 1, plain_text: INPUT } : { count: 0, next: null, results: [] };
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const success = await client.callTool({ name, arguments: args });
    expect(success.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    assertPrivate();

    clearClCache();
    __test.resetCourtCache();
    fetchMock.mockResolvedValue({ ok: false, status: 400, text: async () => JSON.stringify({ detail: INPUT }) });
    const failure = await client.callTool({ name, arguments: args });
    expect(failure.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    assertPrivate();
  });
});
