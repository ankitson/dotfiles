// The 200K limits that bifrost-live-models writes into Pi's settings. No network,
// no cost: `bun test tests/bifrost_compaction_limits.test.ts`
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { syncCompactionLimits } from "../private_dot_pi/private_agent/extensions/bifrost-live-models/compaction-limits.ts";

const EXTENSION = resolve(import.meta.dir, "../private_dot_pi/private_agent/extensions/bifrost-live-models/index.ts");
const tempDir = () => mkdtempSync(join(tmpdir(), "pi-limits-"));
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("limits large models only, drops stale ones and keeps every other setting", () => {
  const dir = tempDir();
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ theme: "dark", compaction: { keepRecentTokens: 30_000, modelOverrides: {
    "other/model": { reserveTokens: 5 },
    "bifrost/gone": { reserveTokens: 1 },
    "bifrost/big": { reserveTokens: 1, keepRecentTokens: 9 },
  } } }));
  syncCompactionLimits(path, [{ id: "big", contextWindow: 1_000_000 }, { id: "small", contextWindow: 128_000 }, { id: "edge", contextWindow: 216_384 }]);
  expect(readJson(path)).toEqual({ theme: "dark", compaction: { keepRecentTokens: 30_000, modelOverrides: {
    "other/model": { reserveTokens: 5 },
    "bifrost/big": { reserveTokens: 800_000, keepRecentTokens: 9 },
  } } });
  expect(readdirSync(dir)).toEqual(["settings.json"]);
});

test("leaves settings it cannot read untouched", () => {
  const path = join(tempDir(), "settings.json");
  writeFileSync(path, "{ half-written");
  const log = spyOn(console, "error").mockImplementation(() => {});
  syncCompactionLimits(path, [{ id: "big", contextWindow: 1_000_000 }]);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
  expect(readFileSync(path, "utf8")).toBe("{ half-written");
});

test("a long task in the real pi compacts at 200K and carries on to the end", async () => {
  const FILES = 20; // 12.5K tokens each
  const dir = tempDir();
  for (let i = 1; i <= FILES; i++) writeFileSync(join(dir, `part${i}.txt`), `part ${i} `.padEnd(50_000, "word "));
  let reads = 0;
  const requestTokens: number[] = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/v1/models")) return Response.json({ data: [{ id: "fake/big", context_length: 1_048_576 }] });
      if (pathname.endsWith("/routing-rules")) return Response.json({ rules: [] });
      if (!pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const body = await request.text();
      const tokens = Math.round(body.length / 4);
      let finish = "stop";
      let delta: object = { content: "SUMMARY" };
      if (JSON.parse(body).tools?.length) {
        requestTokens.push(tokens);
        delta = { content: "ALL DONE" };
        if (reads < FILES && (body.includes("read every part") || body.includes("SUMMARY"))) {
          reads++;
          finish = "tool_calls";
          delta = { tool_calls: [{ index: 0, id: `call_${reads}`, type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: join(dir, `part${reads}.txt`) }) } }] };
        }
      }
      const base = { id: "x", object: "chat.completion.chunk", created: 0, model: "fake" };
      const chunks = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { ...base, choices: [], usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } },
      ];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  writeFileSync(join(dir, "bifrost.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, apiKey: "none" }));

  const pi = async (prompt: string) => {
    const child = Bun.spawn(["pi", "--mode", "json", "-p", "--no-extensions", "-e", EXTENSION, "--model", "bifrost/fake/big", prompt],
      { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
    const timer = setTimeout(() => child.kill(), 25_000);
    const out = await new Response(child.stdout).text();
    clearTimeout(timer);
    return out.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  };
  try {
    await pi("hello"); // the first start finds the model and writes its limit
    expect(readJson(join(dir, "settings.json")).compaction.modelOverrides).toEqual({ "bifrost/fake/big": { reserveTokens: 848_576 } });
    const events = await pi("read every part");
    expect(events.filter((e) => /^(compaction_end|agent_end)$/.test(e.type)).map((e) => e.reason ?? e.type)).toEqual(["threshold", "agent_end"]);
    expect(events.filter((e) => e.type === "message_end" && e.message.role === "assistant").at(-1).message.content.at(-1).text).toBe("ALL DONE");
    expect(reads).toBe(FILES);
    expect(Math.max(...requestTokens)).toBeGreaterThan(180_000);
    expect(Math.max(...requestTokens)).toBeLessThan(200_000);
  } finally {
    server.stop(true);
  }
}, 55_000);
