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
const { default: register } = await import("../private_dot_pi/private_agent/extensions/bifrost-live-models/index.ts");

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Listed = { id: string; name?: string; [key: string]: unknown };

type Options = { virtual?: { id: string; target: string }; cached?: Listed[] };

/** Runs one real catalog refresh against fake Bifrost and Venice replies. */
async function refreshedModels(listed: Listed[], venice: Record<string, string> | "down", { virtual, cached = [] }: Options = {}): Promise<any[]> {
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
  return provider.refreshModels({ stored, allowNetwork: true, force: true, publish: async () => {} });
}

async function shownNames(listed: Listed[], venice: Record<string, string> | "down", options: Options = {}) {
  const models = await refreshedModels(listed, venice, options);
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
    "venice/openai-gpt-61-sol": "GPT-6.1 Sol · VN",
    "codex/gpt-6.1-sol": "GPT-6.1 Sol · CX",
    "nanogpt/openai/gpt-6.1-sol:thinking": "GPT-6.1 Sol (thinking) · NG",
    "nvidia/nvidia/cosmos-reason2-8b": "Cosmos Reason2 8B · NV",
  });
});

test("spells slugs properly when nobody names the model, as when Venice is down", async () => {
  const slugs = {
    "venice/deepseek-v4-1-flash-1214": "DeepSeek V4.1 Flash 1214 · VN",
    "venice/grok-4-20-multi-agent": "Grok 4.20 Multi Agent · VN",
    "venice/openai-gpt-4o-2024-11-20": "OpenAI GPT 4O 2024-11-20 · VN",
    "anthropic/claude-haiku-4-5-20251001": "Claude Haiku 4.5 20251001 · AN",
    "tinfoil/glm-5-3": "GLM 5.3 · TF",
    "ollama/internlm2_5-20b-chat": "Internlm2.5 20B Chat · OL",
    "opencode-zen/qwen3.6-35b-a3b": "Qwen3.6 35B A3B · OC",
    "opencode-go/kimi-k3": "Kimi K3 · OG",
  };
  expect(await shownNames(Object.keys(slugs).map(id => ({ id })), "down")).toEqual(slugs);
});

test("always says when a model is end-to-end encrypted or runs in a TEE", async () => {
  const listed = ["venice/z-ai-glm-5-3", "venice/e2ee-glm-5-3-p", "venice-e2ee/e2ee-glm-5-3-p", "nanogpt/TEE/glm-5.3"].map(id => ({ id }));
  expect(await shownNames(listed, { "z-ai-glm-5-3": "GLM 5.3", "e2ee-glm-5-3-p": "GLM 5.3" })).toEqual({
    "venice/z-ai-glm-5-3": "GLM 5.3 · VN",
    "venice/e2ee-glm-5-3-p": "GLM 5.3 E2EE · VN",
    "venice-e2ee/e2ee-glm-5-3-p": "GLM 5.3 · VN E2EE",
    "nanogpt/TEE/glm-5.3": "GLM 5.3 (TEE) · NG",
  });
});

test("tells apart one model listed from several authors", async () => {
  const names = await shownNames([
    { id: "nanogpt/heabsy/deepseek-v4.1-flash-uncensored" },
    { id: "nanogpt/lyber/deepseek-v4.1-flash-uncensored" },
  ], {});
  expect(Object.values(names)).toEqual([
    "DeepSeek V4.1 Flash Uncensored (heabsy) · NG",
    "DeepSeek V4.1 Flash Uncensored (lyber) · NG",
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
  expect(names["codex/gpt-6.2-sol"]).toBe("GPT-6.2 Sol · CX");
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

test("overlays DeepSeek capabilities while preferring live OpenCode Go prices and limits", async () => {
  const [model] = await refreshedModels([{
    id: "opencode-go/deepseek-v4.1-flash",
    context_length: 1000000,
    max_output_tokens: 123456,
    pricing: {
      prompt: "0.0000010000",
      completion: "0.0000020000",
      input_cache_read: "0.0000000100",
      input_cache_write: "0.0000000200",
    },
  }], {});

  expect(model).toMatchObject({
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 123456,
    cost: { input: 1, output: 2, cacheRead: 0.01, cacheWrite: 0.02 },
    compat: {
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
      supportsStore: false,
      supportsStrictMode: true,
    },
  });
  expect(model.thinkingLevelMap).toEqual({
    off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
  });
});

test("keeps Fast levels and fallback prices exact and never overlays another provider", async () => {
  const models = await refreshedModels([
    { id: "opencode-go/deepseek-v4.1-flash-fast" },
    { id: "opencode-zen/deepseek-v4.1-flash" },
    { id: "opencode-go/not-in-the-pi-snapshot" },
  ], {});
  const byId = Object.fromEntries(models.map(model => [model.id, model]));
  const fast = byId["opencode-go/deepseek-v4.1-flash-fast"];

  expect(fast).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
    maxTokens: 384000,
    cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  });
  expect(fast.thinkingLevelMap).toEqual({
    minimal: null, low: null, medium: null, high: "high", max: "max",
  });
  expect(byId["opencode-zen/deepseek-v4.1-flash"]).toMatchObject({ reasoning: false, input: ["text"] });
  expect(byId["opencode-zen/deepseek-v4.1-flash"].compat).toBeUndefined();
  expect(byId["opencode-go/not-in-the-pi-snapshot"]).toMatchObject({ reasoning: false, input: ["text"] });
});

test("does not copy native Responses compatibility onto Bifrost's OpenAI-completions route", async () => {
  const [model] = await refreshedModels([{ id: "opencode-go/gpt-6-luna" }], {});
  expect(model).toMatchObject({
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: {
      off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
    },
  });
  expect(model.compat).toBeUndefined();
});

test("inherits the OpenCode Go overlay through a virtual routing target", async () => {
  const target = "opencode-go/deepseek-v4.1-flash";
  const models = await refreshedModels([{ id: target }], {}, {
    virtual: { id: "email-triage/main", target },
  });
  const virtual = models.find(model => model.id === "email-triage/main");
  expect(virtual).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
    maxTokens: 384000,
    thinkingLevelMap: {
      off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
    },
    compat: { requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" },
  });
});
