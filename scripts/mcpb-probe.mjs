#!/usr/bin/env node
/**
 * CHANNEL RUNG — the .mcpb bundle, exercised the way a person installing it is.
 *
 * Sibling of scripts/pack-probe.mjs, which covers the npm channel. Neither
 * substitutes for the other: the npm channel resolves a bin shim, the bundle
 * channel launches whatever `server.mcp_config` in the manifest says. A typo in
 * entry_point is invisible to every test in this repo and to pack-probe, and
 * fatal to every installer.
 *
 * It unpacks the real .mcpb, reads the manifest OUT OF THE BUNDLE, builds the
 * command from mcp_config with ${__dirname} substituted the way a host does,
 * spawns it, and speaks MCP JSON-RPC over stdio.
 *
 * COURTLISTENER_API_TOKEN is stripped from the child's environment. The
 * manifest marks the token required (2026-11-28), but the bundle must still
 * start and serve tools/list without one, and court_list is still keyless. A
 * probe that inherited the author's token would quietly become a test that
 * needs a secret.
 *
 * Run: npm run verify:mcpb   (packs first, then probes)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Before the temp dir and the child exist there is nothing to clean up. */
const abort = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};
/**
 * Inside the probe a verdict is THROWN, never process.exit()ed: exit() skips
 * the finally block, which is the only place the server child is stopped and
 * the unpacked bundle removed, so every FAIL and every SKIP leaked both.
 */
class Verdict extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (m) => {
  throw new Verdict(1, `FAIL: ${m}`);
};
const ok = (m) => console.log(`  ok  ${m}`);

// The mcpb CLI runs as a plain node script, without a shell: through `npx` and
// shell:true, a bundle or temp path containing a space was split in two.
const mcpbPkgDir = join(repo, "node_modules", "@anthropic-ai", "mcpb");
const mcpbBin = JSON.parse(readFileSync(join(mcpbPkgDir, "package.json"), "utf8")).bin;
const mcpbCli = join(mcpbPkgDir, typeof mcpbBin === "string" ? mcpbBin : Object.values(mcpbBin)[0]);

/**
 * Error text that says something about the network or about CourtListener, and
 * nothing about this bundle. Matching means SKIP-and-name, never PASS.
 */
const NOT_A_VERDICT_ON_THE_BUNDLE =
  /HTTP (429|5\d\d)|throttled|timed? ?out|fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network/i;

const manifestSrc = JSON.parse(readFileSync(join(repo, "manifest.json"), "utf8"));
const bundle =
  process.env.MCPB_BUNDLE ?? join(repo, "build", `${manifestSrc.name}-${manifestSrc.version}.mcpb`);
if (!existsSync(bundle)) abort(`no bundle at ${bundle} — run npm run mcpb:pack first`);
console.log(`mcpb-probe: ${bundle}`);

const dir = mkdtempSync(join(tmpdir(), "mcpbprobe-"));
let child;
try {
  // --- 1. unpack, as an installer's host does ------------------------------
  const unpacked = spawnSync(process.execPath, [mcpbCli, "unpack", bundle, dir], { encoding: "utf8" });
  if (unpacked.status !== 0) fail(`mcpb unpack failed: ${(unpacked.stdout ?? "") + (unpacked.stderr ?? "")}`);

  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) fail("the bundle carries no manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  ok(`unpacked ${manifest.name}@${manifest.version}, manifest_version ${manifest.manifest_version}`);

  // --- 2. the bundle must not ship sources, tests or secrets ---------------
  const files = [];
  (function walk(d) {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(relative(dir, p).split("\\").join("/"));
    }
  })(dir);
  const leaked = files.filter((f) => /^(test\/|smoke\.ts|server\.ts|index\.ts|tsconfig|vitest\.config|\.env)/.test(f));
  if (leaked.length) fail(`bundle leaks non-shippable files: ${leaked.slice(0, 10).join(", ")}`);
  ok(`bundle is ${files.length} files, no sources, tests or env files`);

  // --- 3. the declared entry point has to exist ----------------------------
  const entry = manifest.server?.entry_point;
  if (!entry) fail("manifest declares no server.entry_point");
  const entryPath = join(dir, entry);
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    fail(`server.entry_point "${entry}" does not exist in the bundle`);
  }
  ok(`entry_point ${entry} exists`);

  // --- 4. launch through mcp_config, the way a host does -------------------
  const cfg = manifest.server?.mcp_config;
  if (!cfg?.command || !Array.isArray(cfg.args)) fail("manifest declares no usable server.mcp_config");
  const subst = (s) => String(s).replaceAll("${__dirname}", dir);
  const args = cfg.args.map(subst);

  // This models ONE of the two things a host can do with an env entry whose
  // user_config value is unset (the token is required since 2026-11-28, so a
  // conforming install dialog should not get here, but a host may still
  // launch without it): drop the entry. The other is to pass the
  // "${user_config...}" placeholder through verbatim, and nothing in the mcpb
  // package documents which — so server.ts treats a bare placeholder as no
  // token rather than sending it as one.
  const childEnv = { ...process.env };
  delete childEnv.COURTLISTENER_API_TOKEN;
  for (const [k, v] of Object.entries(cfg.env ?? {})) {
    if (/\$\{user_config\./.test(String(v))) continue;
    childEnv[k] = subst(v);
  }
  ok(`launching: ${cfg.command} ${args.map((a) => (a === args[0] ? "<bundle>/" + entry : a)).join(" ")} (no token in env)`);

  // No shell: a host launches command + args as an argv, so a ${__dirname}
  // with a space stays one argument, and kill() reaches the server itself
  // rather than a shell that leaves the server running.
  child = spawn(cfg.command, args, { stdio: ["pipe", "pipe", "pipe"], cwd: dir, env: childEnv });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
  const waitFor = async (id, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const msg = out
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .find((m) => m && m.id === id);
      if (msg) return msg;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mcpb-probe", version: "1.0.0" } },
  });
  const init = await waitFor(1, 15000);
  if (!init?.result) fail(`no initialize response. stderr: ${err.slice(0, 600)}`);
  ok(`initialize -> ${init.result.serverInfo?.name}@${init.result.serverInfo?.version}`);

  // The handshake version is a THIRD copy of the version, and it was the one
  // nothing compared: mcpb-pack cross-checks manifest.json against
  // package.json, and this line only printed what the server reported. 1.1.0
  // shipped an eleventh tool and the whole .mcpb channel while the bundle
  // filename and the handshake still read as the 10-tool 1.1.0.
  const servedVersion = init.result.serverInfo?.version;
  if (servedVersion !== manifest.version) {
    fail(`server reports version ${servedVersion}, bundle says ${manifest.version}`);
  }
  ok(`served version matches the bundle (${manifest.version})`);

  // A notification carries no id; with one it is a request for an unknown method.
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
  const listed = await waitFor(3, 15000);
  const tools = listed?.result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) fail(`tools/list returned nothing. stderr: ${err.slice(0, 600)}`);

  const served = tools.map((t) => t.name).sort();
  const declared = (manifest.tools ?? []).map((t) => t.name).sort();
  if (declared.length === 0) fail("manifest declares no tools");
  if (JSON.stringify(served) !== JSON.stringify(declared)) {
    fail(`the manifest's tool list and the server's disagree.\n  manifest: ${declared.join(", ")}\n  served:   ${served.join(", ")}`);
  }
  const malformed = tools.filter((t) => !t.name || !t.description || !t.inputSchema);
  if (malformed.length) fail(`tools missing name/description/inputSchema: ${malformed.map((t) => t.name).join(", ")}`);
  ok(`tools/list -> ${served.length}, matching the manifest: ${served.join(", ")}`);

  // --- 5. a keyless call has to round-trip, or the bundle is a brochure ----
  // court_list, because it is the one tool upstream still serves without a
  // token: on 2026-11-28 /search/ (opinion_search, docket_lookup, cited_by,
  // oral_arguments), /people/ (judge_lookup) and /audio/{id}/
  // (oral_argument_transcript) all answered HTTP 401 "Authentication
  // credentials were not provided." to an anonymous curl, and /courts/
  // answered 200. This step called opinion_search until then.
  const KEYLESS_TOOL = "court_list";
  send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: KEYLESS_TOOL, arguments: { jurisdiction: "S", limit: 1 } },
  });
  const called = await waitFor(4, 45000);
  if (!called?.result) fail(`no tools/call response. stderr: ${err.slice(0, 600)}`);

  // Every result opens with the fixed untrusted-content label (b499719) and
  // the data follows it. This step read content[0] for two releases, so it
  // parsed the label as JSON and its skip regex never saw upstream's message.
  // The label is checked, not just skipped: a result without it is a
  // regression in the bundle.
  const blocks = called.result.content ?? [];
  const LABEL_PREFIX = "[UNTRUSTED THIRD-PARTY CONTENT]";
  if (!String(blocks[0]?.text ?? "").startsWith(LABEL_PREFIX)) {
    fail(`the result does not open with the untrusted-content label: ${String(blocks[0]?.text ?? "").slice(0, 160)}`);
  }
  const data = blocks.slice(1).find((b) => b?.type === "text" && !String(b.text).startsWith(LABEL_PREFIX));
  const text = data?.text ?? "";
  if (!data) fail("the result carries the label and no data block");
  if (called.result.isError) {
    // A throttle or an upstream outage is not a verdict on this bundle. It is
    // also not a pass: it is reported as a skip and named.
    //
    // Transport failures belong in this set and were missing from it. A DNS or
    // socket failure surfaces as fetch's own message — "fetch failed",
    // ENOTFOUND, ECONNRESET — which matched none of HTTP 429/5xx, "throttled"
    // or "timeout", so a network blip on a CI runner reported the BUNDLE as
    // broken. This rung runs on every push, which makes the false red the
    // likely one.
    if (NOT_A_VERDICT_ON_THE_BUNDLE.test(text)) {
      console.log(`  SKIP keyless ${KEYLESS_TOOL}: upstream said "${text.slice(0, 160)}"`);
      throw new Verdict(0, "PASS (with 1 skipped) — the bundle starts and serves its tools; the live call could not be made.");
    }
    // Upstream withdrawing anonymous access from the last keyless endpoint is
    // a fact about CourtListener, not about this bundle: the server read no
    // token (it was stripped) and said so. Named, never a pass.
    if (/HTTP 401|Anonymous API access is unavailable/i.test(text)) {
      console.log(`  SKIP keyless ${KEYLESS_TOOL}: no tool is keyless any more — upstream refused anonymous access: "${text.slice(0, 160)}"`);
      throw new Verdict(0, "PASS (with 1 skipped) — the bundle starts and serves its tools; no keyless call exists to make.");
    }
    fail(`keyless ${KEYLESS_TOOL} returned an error: ${text.slice(0, 400)}`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    fail(`keyless ${KEYLESS_TOOL} returned a data block that is not JSON: ${text.slice(0, 160)}`);
  }
  if (!Array.isArray(body.courts)) fail(`keyless ${KEYLESS_TOOL} returned no courts array`);
  if (body.courts.length === 0) fail(`keyless ${KEYLESS_TOOL} returned no state courts`);
  if (typeof body.disclaimer !== "string") fail(`keyless ${KEYLESS_TOOL} returned no records-only disclaimer`);
  ok(`keyless ${KEYLESS_TOOL} -> ${body.returned} court(s): ${body.courts[0]?.id ?? "?"} ${body.courts[0]?.full_name ?? ""}`);

  console.log("PASS — the bundle installs, starts through its own mcp_config, and answers a keyless call.");
} catch (e) {
  if (!(e instanceof Verdict)) throw e;
  (e.code === 0 ? console.log : console.error)(e.message);
  process.exitCode = e.code;
} finally {
  // Close stdin first so the server can exit on its own; kill only if it has
  // not. Windows holds the directory until the child really exits; an EBUSY
  // during teardown is not a verdict on the artifact.
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    const timer = (ms) => new Promise((r) => setTimeout(r, ms));
    if ((await Promise.race([exited.then(() => true), timer(2000).then(() => false)])) === false) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      await Promise.race([exited, timer(3000)]);
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* leave it to the OS */
  }
}
