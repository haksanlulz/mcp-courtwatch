// Regression tests for defects found by a blind review on 2026-12-06. Each
// describe block names the behaviour it pins; every test here was run red on
// the code before its fix.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, __test, clearClCache } from "../server.js";

let fetchMock: ReturnType<typeof vi.fn>;
let client: Client;

function jsonResponse(
  body: unknown,
  init: { status?: number; redirected?: boolean; url?: string } = {},
) {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: init.redirected ?? false,
    url: init.url ?? "",
    text: async () => JSON.stringify(body),
  };
}

async function call(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

function payload(result: any) {
  if (result.isError) throw new Error(`tool error: ${result.content.map((c: any) => c.text).join(" | ")}`);
  return JSON.parse(result.content[1].text);
}

function errorText(result: any): string {
  expect(result.isError).toBe(true);
  return result.content.map((c: any) => c.text).join("\n");
}

/** The cursor CourtListener's DRF CursorPagination would issue for position p. */
function drfCursor(position: number): string {
  return Buffer.from(`p=${position}`, "ascii").toString("base64");
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, "base64").toString("ascii");
}

beforeEach(async () => {
  clearClCache();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  process.env.COURTLISTENER_API_TOKEN = "test-token";
  __test.resetCourtCache();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.COURTLISTENER_API_TOKEN;
  delete process.env.COURTWATCH_THROTTLE_MS;
});

// /opinions-cited/ and /docket-entries/ serve a fixed 20-row page and ignore
// page_size (live: /opinions-cited/?citing_opinion=108713&page_size=3 returned
// 20 rows). Both order by -id, so the cursor's position is a row id.
describe("a limit below the page size does not skip rows", () => {
  const page = (field: "authorities" | "entries") => ({
    count: "https://www.courtlistener.com/api/rest/v4/x/?count=on",
    next: `https://www.courtlistener.com/api/rest/v4/x/?cursor=${encodeURIComponent(drfCursor(21))}`,
    previous: null,
    results: Array.from({ length: 20 }, (_, i) =>
      field === "authorities"
        ? { id: 40 - i, cited_opinion: i + 1, citing_opinion: 1, depth: 1 }
        : { id: 40 - i, entry_number: i + 1, recap_documents: [] },
    ),
  });

  it("case_authorities continues from the last row it returned", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(page("authorities")));
    const body = payload(await call("case_authorities", { opinion_id: 1, limit: 3 }));
    expect(body.results.map((r: any) => r.cited_opinion_id)).toEqual([1, 2, 3]);
    expect(decodeCursor(body.next_cursor)).toBe("p=38");
  });

  it("docket_entries continues from the last row it returned", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(page("entries")));
    const body = payload(await call("docket_entries", { docket_id: 1, limit: 3 }));
    expect(body.results.map((r: any) => r.entry_number)).toEqual([1, 2, 3]);
    expect(decodeCursor(body.next_cursor)).toBe("p=38");
  });

  it("docket_entries still returns a cursor when the sliced page was the last one", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...page("entries"), next: null }));
    const body = payload(await call("docket_entries", { docket_id: 1, limit: 3 }));
    expect(decodeCursor(body.next_cursor)).toBe("p=38");
  });

  it("keeps the upstream cursor when nothing was sliced off", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(page("authorities")));
    const body = payload(await call("case_authorities", { opinion_id: 1, limit: 20 }));
    expect(decodeCursor(body.next_cursor)).toBe("p=21");
  });
});

// eyecite reports Python string offsets (code points); the caller's string is
// indexed in UTF-16 code units.
describe("citation offsets land on the citation when the text has astral characters", () => {
  it("converts code-point offsets to UTF-16 offsets", async () => {
    const text = "  \u{1F600} See 410 U.S. 113 here";
    // Python, over text.strip(): "\U0001F600 See " is 6 code points.
    fetchMock.mockResolvedValueOnce(
      jsonResponse([{ citation: "410 U.S. 113", status: 200, start_index: 6, end_index: 18, clusters: [] }]),
    );
    const body = payload(await call("citation_lookup", { text }));
    const r = body.results[0];
    expect(text.slice(r.start_index, r.end_index)).toBe("410 U.S. 113");
  });
});

describe("the citation length guard counts what the server counts", () => {
  it("accepts 32,001 code points that are 64,001 UTF-16 units", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    const res = await call("citation_lookup", { text: "\u{1F600}".repeat(32000) + "x" });
    expect(res.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not strip a trailing U+FEFF that Python's str.strip() keeps", async () => {
    const res = await call("citation_lookup", { text: "x".repeat(64000) + "﻿" });
    expect(errorText(res)).toMatch(/64001/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("citation_lookup counts only citations it checked", () => {
  it("does not count an over-cap citation as checked", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        { citation: "1 U.S. 1", status: 200, clusters: [] },
        { citation: "2 U.S. 2", status: 429, clusters: [] },
      ]),
    );
    const body = payload(await call("citation_lookup", { text: "1 U.S. 1 and 2 U.S. 2" }));
    expect(body.citations_recognized).toBe(2);
    expect(body.citations_checked).toBe(1);
    expect(body.not_checked).toBe(1);
  });
});

describe("cluster redirects", () => {
  it("accepts a same-origin redirect to the replacement cluster and names both ids", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { id: 2, case_name: "Replacement" },
        { redirected: true, url: "https://www.courtlistener.com/api/rest/v4/clusters/2/" },
      ),
    );
    const body = payload(await call("case_detail", { id: 1 }));
    expect(body.id).toBe(2);
    expect(body.requested_id).toBe(1);
  });

  it("still refuses a mismatched id that did not come from a redirect", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 2, case_name: "Other" }));
    expect(errorText(await call("case_detail", { id: 1 }))).toMatch(/expected the record with id 1/);
  });

  it("refuses a redirect that leaves the clusters endpoint", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: 2 }, { redirected: true, url: "https://example.com/api/rest/v4/clusters/2/" }),
    );
    expect(errorText(await call("case_detail", { id: 1 }))).toMatch(/expected the record with id 1/);
  });
});

describe("HTML opinion text", () => {
  const opinion = (html: string) => ({ id: 7, type: "010combined", html, cluster: null });

  it("keeps inline markup adjacent and decodes numeric and named entities", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(opinion("<p>non<em>payment</em> isn&#39;t &quot;waived&quot; under &sect;&#x20;5.</p><p>Next</p>")),
    );
    const body = payload(await call("case_detail", { id: 7, type: "opinion", find: "nonpayment" }));
    expect(body.find_result.found).toBe(true);
    expect(body.text).toBe('nonpayment isn\'t "waived" under § 5. Next');
  });

  it("does not split a linked citation from its punctuation", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(opinion('<p>See <span class="citation"><a href="/c/U.S./410/113/">410 U.S. 113</a></span>, 115.</p>')),
    );
    const body = payload(await call("case_detail", { id: 7, type: "opinion" }));
    expect(body.text).toBe("See 410 U.S. 113, 115.");
  });

  it("decodes &amp;lt; once, not twice", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(opinion("<p>a &amp;lt; b</p>")));
    const body = payload(await call("case_detail", { id: 7, type: "opinion" }));
    expect(body.text).toBe("a &lt; b");
  });
});

describe("argument types", () => {
  it("rejects an array where an integer is declared", async () => {
    expect(errorText(await call("case_detail", { id: [1] }))).toMatch(/id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a non-boolean include_transcript_status", async () => {
    expect(errorText(await call("oral_arguments", { q: "x", include_transcript_status: "true" }))).toMatch(
      /include_transcript_status/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an object where a string is declared", async () => {
    expect(errorText(await call("opinion_search", { q: { $ne: 1 } }))).toMatch(/q/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("court_list without a name filter", () => {
  it("says so when the rate limit cut the walk short", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          count: 3359,
          next: "https://www.courtlistener.com/api/rest/v4/courts/?page=2",
          previous: null,
          results: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, full_name: `Court ${i}` })),
        }),
      )
      .mockResolvedValue(
        jsonResponse({ detail: "Request was throttled. Expected available in 3600 seconds." }, { status: 429 }),
      );
    const body = payload(await call("court_list", {}));
    expect(body.returned).toBe(20);
    expect(body.complete).toBe(false);
    expect(body.note).toMatch(/rate limit/i);
  });
});

describe("find with an offset inside a surrogate pair", () => {
  it("never reports a match before the requested offset", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 7, plain_text: "\u{1F600} x \u{1F600}" }));
    const body = payload(await call("case_detail", { id: 7, type: "opinion", offset: 1, find: "\u{1F600}" }));
    expect(body.find_result.found).toBe(true);
    expect(body.find_result.match_offset).toBeGreaterThanOrEqual(1);
    expect(body.find_result.match_offset).toBe(5);
  });
});

describe("date filters", () => {
  it("rejects year 0000, which CourtListener's date fields cannot hold", async () => {
    expect(errorText(await call("opinion_search", { q: "x", filed_after: "0000-01-01" }))).toMatch(/filed_after/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("COURTWATCH_THROTTLE_MS above the timer range", () => {
  it("falls back to the default with a warning instead of becoming a 1 ms gap", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.COURTWATCH_THROTTLE_MS = "2147483648";
    vi.resetModules();
    await import("../server.js");
    const text = stderr.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(text).toMatch(/COURTWATCH_THROTTLE_MS/);
  });
});
