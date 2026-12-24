// Names that Pi and T3 show for Bifrost models. No network: `bun test tests`
import { afterEach, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Read before the extension loads, so tests never see this machine's own bifrost.json.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-agent-"));
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "bifrost.json"),
  JSON.stringify({ url: "https://relay.test/", apiKeyCommand: ["bash", "-c", "printf test-key"] }));
const { default: register } = await import("../private_dot_pi/private_agent/extensions/bifrost-live-models.ts");

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Listed = { id: string; name?: string };

type Options = { virtual?: { id: string; target: string }; cached?: Listed[] };

/** Runs one real catalog refresh against fake Bifrost and Venice replies; returns id -> shown name. */
async function shownNames(listed: Listed[], venice: Record<string, string> | "down", { virtual, cached = [] }: Options = {}) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://api.venice.ai/")) {
      if (venice === "down") throw new Error("offline");
      return Response.json({ data: Object.entries(venice).map(([id, name]) => ({ id, model_spec: { name } })) });
    }
    if (url.includes("/routing-rules")) {
      const rule = virtual && { enabled: true, scope: "global", cel_expression: `model == '${virtual.id}'`, targets: [{ model: virtual.target }] };
      return Response.json({ rules: rule ? [rule] : [] });
    }
    if (url.includes("?provider=")) return Response.json({ error: { message: "Please try signing in again." } }, { status: 500 });
    return Response.json({ data: listed });
  }) as typeof fetch;

  let provider: any;
  register({ registerProvider: (_id: string, config: unknown) => { provider = config; }, on: () => {} } as any);
  const stored = { models: cached.map(m => ({ ...m, provider: "bifrost" })), checkedAt: 0 };
  const models = await provider.refreshModels({ stored, allowNetwork: true, force: true, publish: async () => {} });
  return Object.fromEntries(models.map((m: Listed) => [m.id, m.name]));
}

test("uses the provider's own name, then another provider's, then the slug", async () => {
  const names = await shownNames([
    { id: "openrouter/openai/gpt-6.1-sol", name: "OpenAI: GPT-6.1 Sol" },
    { id: "openrouter/openai/gpt-6.1-sol:batch", name: "OpenAI: GPT-6.1 Sol (batch)" },
    { id: "venice/openai-gpt-61-sol" },
    { id: "codex/gpt-6.1-sol" },
    { id: "nanogpt/openai/gpt-6.1-sol:thinking" },
    { id: "nvidia/nvidia/cosmos-reason2-8b" },
  ], { "openai-gpt-61-sol": "GPT-6.1 Sol" });
  expect(names).toEqual({
    "openrouter/openai/gpt-6.1-sol": "GPT-6.1 Sol · OR",
    "openrouter/openai/gpt-6.1-sol:batch": "GPT-6.1 Sol (batch) · OR",
    "venice/openai-gpt-61-sol": "GPT-6.1 Sol · Venice",
    "codex/gpt-6.1-sol": "GPT-6.1 Sol · Codex",
    "nanogpt/openai/gpt-6.1-sol:thinking": "GPT-6.1 Sol (thinking) · NanoGPT",
    "nvidia/nvidia/cosmos-reason2-8b": "Cosmos Reason2 8B · NVIDIA",
  });
});

test("spells slugs properly when nobody names the model, as when Venice is down", async () => {
  const slugs = {
    "venice/deepseek-v4-1-flash-1214": "DeepSeek V4.1 Flash 1214 · Venice",
    "venice/grok-4-20-multi-agent": "Grok 4.20 Multi Agent · Venice",
    "venice/openai-gpt-4o-2024-11-20": "OpenAI GPT 4O 2024-11-20 · Venice",
    "anthropic/claude-haiku-4-5-20251001": "Claude Haiku 4.5 20251001 · Anthropic",
    "tinfoil/glm-5-3": "GLM 5.3 · Tinfoil",
    "ollama/internlm2_5-20b-chat": "Internlm2.5 20B Chat · Ollama",
    "opencode-zen/qwen3.6-35b-a3b": "Qwen3.6 35B A3B · Zen",
  };
  expect(await shownNames(Object.keys(slugs).map(id => ({ id })), "down")).toEqual(slugs);
});

test("always says when a model is end-to-end encrypted or runs in a TEE", async () => {
  const listed = ["venice/z-ai-glm-5-3", "venice/e2ee-glm-5-3-p", "venice-e2ee/e2ee-glm-5-3-p", "nanogpt/TEE/glm-5.3"].map(id => ({ id }));
  expect(await shownNames(listed, { "z-ai-glm-5-3": "GLM 5.3", "e2ee-glm-5-3-p": "GLM 5.3" })).toEqual({
    "venice/z-ai-glm-5-3": "GLM 5.3 · Venice",
    "venice/e2ee-glm-5-3-p": "GLM 5.3 E2EE · Venice",
    "venice-e2ee/e2ee-glm-5-3-p": "GLM 5.3 · Venice E2EE",
    "nanogpt/TEE/glm-5.3": "GLM 5.3 (TEE) · NanoGPT",
  });
});

test("tells apart one model listed from several authors", async () => {
  const names = await shownNames([
    { id: "nanogpt/heabsy/deepseek-v4.1-flash-uncensored" },
    { id: "nanogpt/lyber/deepseek-v4.1-flash-uncensored" },
  ], {});
  expect(Object.values(names)).toEqual([
    "DeepSeek V4.1 Flash Uncensored (heabsy) · NanoGPT",
    "DeepSeek V4.1 Flash Uncensored (lyber) · NanoGPT",
  ]);
});

test("shows a routing rule's own selector, not its target's name", async () => {
  const names = await shownNames([{ id: "venice/kimi-k3" }], { "kimi-k3": "Kimi K3" }, { virtual: { id: "email-triage/main", target: "venice/kimi-k3" } });
  expect(names["email-triage/main"]).toBe("email-triage/main");
});

test("names models kept from the cache because their provider did not answer", async () => {
  const names = await shownNames(
    [{ id: "openrouter/openai/gpt-6.2-sol", name: "OpenAI: GPT-6.2 Sol" }], {},
    { cached: [{ id: "codex/gpt-6.2-sol", name: "Codex/gpt 6.2 Sol" }] },
  );
  expect(names["codex/gpt-6.2-sol"]).toBe("GPT-6.2 Sol · Codex");
});

test("uses the address and key command from bifrost.json", async () => {
  let provider: any;
  register({ registerProvider: (_id: string, config: unknown) => { provider = config; }, on: () => {} } as any);
  expect(provider.baseUrl).toBe("https://relay.test/openai/v1");
  expect(provider.apiKey).toStartWith("!");
  expect(execSync(provider.apiKey.slice(1), { encoding: "utf8" })).toBe("test-key");

  const seen: Array<[string, string | null]> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push([String(input), new Headers(init?.headers).get("authorization")]);
    return Response.json({ data: [{ id: "venice/kimi-k3" }] });
  }) as typeof fetch;
  await provider.refreshModels({ allowNetwork: true, force: true, publish: async () => {} });
  expect(seen).toContainEqual(["https://relay.test/v1/models", "Bearer test-key"]);
  // The Bifrost key must never go to Venice.
  expect(seen.find(([url]) => url.startsWith("https://api.venice.ai/"))?.[1]).toBeNull();
});
