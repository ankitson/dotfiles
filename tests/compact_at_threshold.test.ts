// Runs the real `pi` with compact-at-threshold.ts against a local fake model, so
// it costs nothing and needs no network: `bun test tests/compact_at_threshold.test.ts`
// COMPACT_EXTENSION=<path> tests another copy of the extension.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const EXTENSION = process.env.COMPACT_EXTENSION ??
  resolve(import.meta.dir, "../private_dot_pi/private_agent/extensions/compact-at-threshold.ts");
const FILES = 12;
const FILE_CHARS = 40_000; // ~10K tokens each, against a 50K threshold

type Summary = "ok" | "fails" | "hangs";

/** The model reads part 1..FILES one per turn, then says ALL DONE. */
async function runTask(summary: Summary, finalTurnTokens?: number) {
  const dir = mkdtempSync(join(tmpdir(), "pi-compact-"));
  for (let i = 1; i <= FILES; i++) writeFileSync(join(dir, `part${i}.txt`), `part ${i} `.padEnd(FILE_CHARS, "word "));

  let reads = 0;
  const seen = { summaries: 0, contextSizes: [] as number[], afterSummary: [] as string[] };
  // "hangs" presses stop during the summary, which needs RPC mode (what T3 uses).
  let rpc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const body = await request.text();
      const { messages, tools } = JSON.parse(body);
      let delta: any, finish = "stop", tokens = Math.round(body.length / 4);
      if (!tools?.length) {
        seen.summaries++;
        if (summary === "hangs") {
          rpc?.stdin.write(`${JSON.stringify({ type: "abort" })}\n`);
          rpc?.stdin.flush();
          await new Promise((done) => request.signal.addEventListener("abort", done));
          return new Response(null, { status: 499 });
        }
        if (summary === "fails") return Response.json({ error: { message: "summary refused" } }, { status: 400 });
        delta = { content: "SUMMARY-MARKER: reading the parts in order." };
      } else {
        seen.contextSizes.push(tokens);
        if (body.includes("SUMMARY-MARKER")) seen.afterSummary.push(messages.at(-1).role);
        if (reads < FILES) {
          reads++;
          finish = "tool_calls";
          delta = { tool_calls: [{ index: 0, id: `call_${reads}`, type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: join(dir, `part${reads}.txt`) }) } }] };
        } else {
          delta = { content: "ALL DONE" };
          tokens = finalTurnTokens ?? tokens;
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
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fake: {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "none",
    models: [{ id: "fake", contextWindow: 1_000_000, maxTokens: 8_000 }],
  } } }));
  try {
    const mode = summary === "hangs" ? ["--mode", "rpc"] : ["--mode", "json", "-p", "read every part"];
    const child = Bun.spawn(["pi", "--no-extensions", "-e", EXTENSION, "--model", "fake/fake", ...mode], {
      cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_COMPACT_AT_TOKENS: "50000", PI_OFFLINE: "1" },
    });
    if (summary === "hangs") {
      rpc = child;
      child.stdin.write(`${JSON.stringify({ type: "prompt", message: "read every part" })}\n`);
      child.stdin.flush();
    } else {
      child.stdin.end();
    }
    const timer = setTimeout(() => child.kill(), summary === "hangs" ? 12_000 : 40_000);
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    clearTimeout(timer);
    const events = out.split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const last = events.filter((e) => e.type === "message_end" && e.message.role === "assistant").at(-1)?.message;
    const settled = events.some((e) => e.type === "agent_end");
    return { ...seen, reads, last, err, settled, compactions: events.filter((e) => e.entry?.type === "compaction").length };
  } finally {
    server.stop(true);
  }
}

const text = (message: any) => (message?.content ?? []).map((c: any) => c.text ?? "").join("");

test.concurrent("a task that crosses the threshold compacts and carries on to the end", async () => {
  const run = await runTask("ok");
  expect(run.last?.stopReason, run.err).toBe("stop");
  expect(text(run.last)).toBe("ALL DONE");
  expect(run.reads).toBe(FILES);
  // Repeated compaction also works, and each one really shrinks the context.
  expect(run.compactions).toBeGreaterThanOrEqual(2);
  expect(Math.max(...run.contextSizes)).toBeLessThan(75_000);
  // The next request resumes from the last tool result, kept word for word.
  expect(run.afterSummary[0]).toBe("tool");
}, 45_000);

test.concurrent("a failed summary does not stop the task", async () => {
  const run = await runTask("fails");
  expect(run.summaries).toBeGreaterThan(0);
  expect(run.compactions).toBe(0);
  expect(text(run.last), run.err).toBe("ALL DONE");
  expect(run.reads).toBe(FILES);
}, 45_000);

test.concurrent("crossing the threshold on the final answer keeps that answer", async () => {
  const run = await runTask("ok", 90_000);
  expect(text(run.last), run.err).toBe("ALL DONE");
  expect(run.last?.stopReason).toBe("stop");
  expect(run.contextSizes.length).toBe(FILES + 1);
}, 45_000);

test.concurrent("stop works while the summary is being written", async () => {
  const run = await runTask("hangs");
  expect(run.summaries, run.err).toBe(1);
  expect(run.settled).toBe(true);
  expect(run.compactions).toBe(0);
  expect(run.reads).toBeLessThan(FILES);
}, 45_000);
