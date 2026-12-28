// Cache-first Bifrost catalog. Pi loads its persisted provider catalog before
// session startup, then this extension refreshes stale data in the background.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { syncCompactionLimits } from "./compaction-limits.ts";
import { OPENCODE_GO_MODEL_OVERRIDES, type OpenCodeGoModelOverride } from "./opencode-go-model-overrides.ts";

// This file is the same on every machine. A machine that reaches Bifrost another
// way says so in ~/.pi/agent/bifrost.json, which stays out of git:
//   { "url": "https://…", "apiKey": "…" }  or  { "apiKeyCommand": ["op", "read", …] }
type BifrostConfig = { url?: string; apiKey?: string; apiKeyCommand?: string[] };
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
const PI_SETTINGS_PATH = join(PI_AGENT_DIR, "settings.json");
const BIFROST_CONFIG_PATH = join(PI_AGENT_DIR, "bifrost.json");
const BIFROST_CONFIG: BifrostConfig = existsSync(BIFROST_CONFIG_PATH) ? JSON.parse(readFileSync(BIFROST_CONFIG_PATH, "utf8")) : {};
const BIFROST_URL = (BIFROST_CONFIG.url ?? "https://bifrost.dev.ankitson.com").replace(/\/$/, "");
const BIFROST_BASE = `${BIFROST_URL}/openai/v1`;
// Native bifrost list-models endpoint. Unlike the OpenAI-compat
// /openai/v1/models (which lossily converts to the OpenAI wire format and
// only emits id/object/owned_by/created/context_window), this returns the
// full bifrost model: supported_parameters, architecture, pricing, etc.
const BIFROST_MODELS_URL = `${BIFROST_URL}/v1/models`;
// The control-plane API exposes the live routing rules. It is the source of
// truth for virtual model names such as `email-triage/main`; those names do
// not exist in any physical provider's /v1/models response.
const BIFROST_ROUTING_RULES_URL = `${BIFROST_URL}/api/governance/routing-rules?from_memory=true`;
const BIFROST_KEY_COMMAND = BIFROST_CONFIG.apiKeyCommand;
// Bifrost does not require a key from the tailnet. The key tells it which client is asking.
let bifrostKey = BIFROST_KEY_COMMAND ? "" : BIFROST_CONFIG.apiKey ?? "sk-bifrost-local";
const readBifrostKey = () => (bifrostKey ||= execFileSync(BIFROST_KEY_COMMAND![0], BIFROST_KEY_COMMAND!.slice(1), { encoding: "utf8", timeout: 15_000 }).trim());
// Bounds the whole refresh, including per-provider retries. Refresh runs in
// the background, so a generous budget costs nothing at startup.
const FETCH_TIMEOUT_MS = 30000;
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_CONTEXT_WINDOW = 128000;
const FALLBACK_MODEL_ID = "opencode-zen/deepseek-v4-flash-free";

// Subset of bifrost's schemas.Model (see /v1/models). Everything optional —
// thin providers (nanogpt, lmstudio) only return id/owned_by/created.
type ModelEntry = {
  id: string;
  name?: string;
  owned_by?: string;
  context_length?: number;
  context_window?: number;
  max_output_tokens?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  // Virtual models inherit capabilities from their physical routing target.
  metadataSourceId?: string;
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[] };
  reasoning?: { supported_efforts?: string[] };
};
type ModelList = { data: ModelEntry[] };
type RoutingRule = {
  enabled?: boolean;
  // A virtual model is enumerable only when it is explicitly named by the
  // rule. Arbitrary CEL conditions (for example, header-based routing) do not
  // define a model name that Pi can safely offer in its picker.
  cel_expression?: string;
  scope?: string;
  targets?: Array<{ model?: string }>;
};
type RoutingRuleList = { rules?: RoutingRule[] };

type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export default function (pi: ExtensionAPI) {
  if (process.env.BIFROST_LIVE_MODELS_DISABLE) return;

  pi.registerProvider("bifrost", {
    baseUrl: BIFROST_BASE,
    apiKey: BIFROST_KEY_COMMAND ? `!${BIFROST_KEY_COMMAND.map(shellQuote).join(" ")}` : readBifrostKey(),
    api: "openai-completions",
    // A fallback keeps the provider selectable if its catalog was never
    // cached. Normal startup immediately replaces this from context.stored.
    models: [toModel({ id: FALLBACK_MODEL_ID })],
    refreshModels: async (context) => {
      const cached = context.stored;
      const cachedModels = cached?.models.filter((model) => model.provider === "bifrost"
        && (!model.id.startsWith("tinfoil/") || model.id in TINFOIL_MODELS)) ?? [];
      const fallback = cachedModels.length > 0 ? cachedModels : [toModel({ id: FALLBACK_MODEL_ID })];
      const stale = !cached?.checkedAt || Date.now() - cached.checkedAt >= CACHE_TTL_MS;

      if (!context.allowNetwork || context.signal?.aborted || (!context.force && !stale)) {
        if (cachedModels.length > 0) syncCompactionLimits(PI_SETTINGS_PATH, cachedModels);
        return fallback;
      }

      try {
        const models = await fetchModels(cachedModels, context.signal);
        if (context.signal?.aborted || models.length === 0) return fallback;
        await context.publish({ persist: { models, checkedAt: Date.now() } });
        syncCompactionLimits(PI_SETTINGS_PATH, models);
        return models;
      } catch {
        // Keep the last verified catalog; a transient gateway failure must not
        // make the provider disappear or replace it with an empty list.
        return fallback;
      }
    },
  });

  // Pi starts from the cached snapshot. Refresh without awaiting so catalog
  // discovery cannot hold up the prompt; /model also performs a refresh.
  pi.on("session_start", (_event, ctx) => {
    void ctx.modelRegistry.refresh().catch(() => {});
  });
}

// Bifrost answers /v1/models by polling every provider with a hard 5s budget
// per provider (listAllModelsProviderTimeout in core/bifrost.go) and silently
// omits any provider still running at the deadline. Persisting that partial
// list would wipe slow providers (venice, nanogpt, ...) from the picker until
// the next refresh. So every provider in the previous catalog that is missing
// from the aggregate is re-listed through /v1/models?provider=X, which uses
// the provider's own request timeout instead of the 5s cap.
async function fetchModels<T extends { id: string }>(cachedModels: T[], signal?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const veniceNames = fetchVeniceNames(controller.signal);
    const res = await fetch(BIFROST_MODELS_URL, {
      headers: { Authorization: `Bearer ${readBifrostKey()}` },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = (await res.json()) as ModelList;
    const listed = new Set(list.data.map(model => providerOf(model.id)));
    const missing = [...new Set(cachedModels.map(model => providerOf(model.id)))]
      .filter(provider => !listed.has(provider));
    const recovered = await Promise.all(missing.map(provider => fetchProviderModels(provider, controller.signal)));

    const physicalModels = [...list.data];
    const carriedOver: T[] = [];
    missing.forEach((provider, i) => {
      const result = recovered[i];
      if (result.kind === "listed") physicalModels.push(...result.models);
      // Still unreachable: keep its last known models rather than hiding a
      // provider Bifrost can probably still route to.
      else if (result.kind === "failed") carriedOver.push(...cachedModels.filter(model => providerOf(model.id) === provider));
      // "not-configured": removed from Bifrost, or a virtual model prefix
      // (re-added below from routing rules). Drop it.
    });
    // Rule discovery is additive. A transient control-plane failure must not
    // hide physical models from the picker.
    const virtualModels = await fetchVirtualModels(signal).catch(() => []);
    const names = displayNames([...physicalModels, ...carriedOver.map(({ id }) => ({ id }))], await veniceNames);
    const named = <M extends { id: string }>(model: M) => ({ ...model, name: names.get(model.id) ?? model.id });
    return [...mergeVirtualModels(physicalModels.map(named), virtualModels).map(toModel), ...carriedOver.map(named)]
      // Tinfoil also lists embeddings, audio and service endpoints; Pi requires chat models.
      .filter(model => !model.id.startsWith("tinfoil/") || model.id in TINFOIL_MODELS)
      .sort((a, b) => rank(a.id) - rank(b.id));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

type ProviderListing =
  | { kind: "listed"; models: ModelEntry[] }
  | { kind: "not-configured" }
  | { kind: "failed" };

async function fetchProviderModels(provider: string, signal: AbortSignal): Promise<ProviderListing> {
  try {
    const url = `${BIFROST_MODELS_URL}?provider=${encodeURIComponent(provider)}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${readBifrostKey()}` }, signal });
    const body = (await res.json().catch(() => ({}))) as Partial<ModelList> & { error?: { message?: string } };
    if (res.ok && body.data && body.data.length > 0) return { kind: "listed", models: body.data };
    // Bifrost's wording for a provider it has no config for.
    if (res.status === 400 && /failed to get config for provider/.test(body.error?.message ?? "")) {
      return { kind: "not-configured" };
    }
    return { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

function providerOf(id: string): string {
  return id.split("/", 1)[0];
}

async function fetchVirtualModels(signal?: AbortSignal): Promise<Array<{ id: string; targetModel?: string }>> {
  const res = await fetch(BIFROST_ROUTING_RULES_URL, {
    headers: { Authorization: `Bearer ${readBifrostKey()}` },
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = (await res.json()) as RoutingRuleList;
  return (list.rules ?? []).flatMap(rule => advertisedModelsForRule(rule));
}

function advertisedModelsForRule(rule: RoutingRule): Array<{ id: string; targetModel?: string }> {
  // Pi has no virtual-key or request-header context while constructing its
  // picker. Global rules are the only rules unconditionally applicable to the
  // local Bifrost provider. Scoped rules stay hidden rather than leaking or
  // advertising a model that this client cannot route to.
  if (!rule.enabled || rule.scope !== "global" || !rule.cel_expression) return [];

  const ids = enumerableModelNames(rule.cel_expression);
  if (ids.length === 0) return [];
  const targetModel = rule.targets?.[0]?.model;
  return ids.map(id => ({ id, targetModel }));
}

function enumerableModelNames(expression: string): string[] {
  // Handle the two CEL forms that explicitly enumerate a model selector:
  //   model == 'email-triage/main'
  //   model in ['austin/main', 'emo/main']
  // Intentionally do not try to interpret prefix, regex, header, budget, or
  // request-type predicates: those are policies, not advertised model names.
  const ids = new Set<string>();
  for (const match of expression.matchAll(/\bmodel\s*==\s*(['"])([^'"]+)\1/g)) {
    ids.add(match[2]);
  }
  for (const match of expression.matchAll(/\bmodel\s+in\s*\[([^\]]*)\]/g)) {
    for (const entry of match[1].matchAll(/(['"])([^'"]+)\1/g)) ids.add(entry[2]);
  }
  return [...ids];
}

function mergeVirtualModels(
  physicalModels: ModelEntry[],
  virtualModels: Array<{ id: string; targetModel?: string }>,
): ModelEntry[] {
  const byID = new Map(physicalModels.map(model => [model.id, model]));
  for (const virtual of virtualModels) {
    if (byID.has(virtual.id)) continue;
    // Inherit capability metadata from the rule's primary target. The model
    // name remains the virtual selector so Bifrost evaluates the rule first.
    const target = virtual.targetModel ? byID.get(virtual.targetModel) : undefined;
    byID.set(virtual.id, {
      ...target,
      id: virtual.id,
      name: virtual.id,
      metadataSourceId: target?.metadataSourceId ?? target?.id,
    });
  }
  return [...byID.values()];
}

// Tinfoil confidential models (Bifrost provider `tinfoil`, reached only through
// the attesting tinfoil-proxy). Bifrost's /v1/models carries just id and
// context_length for them, so the rest is pinned here from Tinfoil's own
// catalog (https://inference.tinfoil.sh/v1/models: pricing, multimodal,
// supported_efforts) as of 2026-11-12. Costs are USD per million tokens.
// Tinfoil publishes no output cap; maxTokens is a local ceiling (pi sends it
// as max_tokens, and reasoning tokens count toward it).
// thinkingLevelMap is what pi sends as reasoning_effort. `off` matters: GLM-5.3
// and Kimi default to *max* reasoning when the field is absent, so "off" must
// send an explicit value. GLM-5.3 accepts "none" (measured: no reasoning
// trace); Kimi and gpt-oss have no off switch, so off means their lowest.
type TinfoilModel = {
  reasoning?: boolean;
  maxTokens: number;
  image: boolean;
  cost: { input: number; output: number; cacheRead: number };
  thinkingLevelMap: Partial<Record<ThinkingLevel | "off", string | null>>;
};
const TINFOIL_MODELS: Record<string, TinfoilModel> = {
  "tinfoil/llama3-3-70b": {
    maxTokens: 32768,
    reasoning: false,
    image: false,
    cost: { input: 1.75, output: 2.75, cacheRead: 1.75 },
    thinkingLevelMap: {},
  },
  "tinfoil/gemma4-31b": {
    maxTokens: 32768,
    image: true,
    cost: { input: 0.4, output: 1, cacheRead: 0.4 },
    thinkingLevelMap: { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  },
  "tinfoil/glm-5-3": {
    maxTokens: 65536,
    image: false,
    cost: { input: 1.8, output: 5.75, cacheRead: 0.45 },
    thinkingLevelMap: { off: "none", minimal: "low", low: "low", medium: "high", high: "high", xhigh: null, max: "max" },
  },
  "tinfoil/kimi-k3-1-pro": {
    maxTokens: 65536,
    image: true,
    cost: { input: 4, output: 20, cacheRead: 0.4 },
    thinkingLevelMap: { off: "low", minimal: "low", low: "low", medium: "high", high: "high", xhigh: null, max: "max" },
  },
  "tinfoil/deepseek-v4-1-flash": {
    maxTokens: 65536,
    image: true,
    cost: { input: 0.6, output: 1.45, cacheRead: 0.01 },
    thinkingLevelMap: { off: "none", minimal: "low", low: "low", medium: "high", high: "high", xhigh: "xhigh", max: "max" },
  },
  "tinfoil/deepseek-v4-1-flash-1214": {
    maxTokens: 65536,
    image: true,
    cost: { input: 0.6, output: 1.45, cacheRead: 0.01 },
    thinkingLevelMap: { off: "none", minimal: "low", low: "low", medium: "high", high: "high", xhigh: "xhigh", max: "max" },
  },
  "tinfoil/gpt-oss-120b": {
    maxTokens: 32768,
    image: false,
    // No cached-token rate published; cached input bills at the input rate.
    cost: { input: 0.15, output: 0.6, cacheRead: 0.15 },
    thinkingLevelMap: { off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: null, max: null },
  },
};

function toModel(m: ModelEntry) {
  const openCodeGo = OPENCODE_GO_MODEL_OVERRIDES[m.metadataSourceId ?? m.id];
  if (openCodeGo) return toOpenCodeGoModel(m, openCodeGo);
  const tinfoil = TINFOIL_MODELS[m.id];
  if (tinfoil) {
    return {
      id: m.id,
      name: m.name ?? displayName(m.id, nameFromSlug(m.id)),
      provider: "bifrost",
      baseUrl: BIFROST_BASE,
      api: "openai-completions" as const,
      reasoning: tinfoil.reasoning ?? true,
      thinkingLevelMap: tinfoil.thinkingLevelMap,
      input: tinfoil.image ? (["text", "image"] as const) : (["text"] as const),
      cost: { ...tinfoil.cost, cacheWrite: 0 },
      contextWindow: m.context_length ?? m.context_window ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: tinfoil.maxTokens,
    };
  }
  const veniceE2EE = m.id === "venice-e2ee/e2ee-qwen-2-5-7b-p";
  const contextWindow = veniceE2EE ? 32000 : m.context_length ?? m.context_window ?? DEFAULT_CONTEXT_WINDOW;
  const reasoning = supportsReasoning(m);
  return {
    id: m.id,
    name: m.name ?? displayName(m.id, nameFromSlug(m.id)),
    provider: "bifrost",
    baseUrl: BIFROST_BASE,
    api: "openai-completions" as const,
    reasoning,
    // Level map for effort-based models. Identity for every advertised effort
    // — including max, which pi defaults to when thinking is enabled and which
    // is a genuine upstream effort level. If an upstream provider rejects an
    // advertised level, the 400 surfaces honestly instead of being silently
    // downgraded.
    ...(reasoning ? { thinkingLevelMap: inferThinkingLevels(m) } : {}),
    input: supportsImages(m) ? (["text", "image"] as const) : (["text"] as const),
    cost: { input: veniceE2EE ? 0.05 : 0, output: veniceE2EE ? 0.13 : 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: veniceE2EE ? 4096 : Math.min(contextWindow, 128000),
  };
}

/** Applies only OpenCode Go capabilities; Bifrost remains the routing endpoint. */
function toOpenCodeGoModel(m: ModelEntry, override: OpenCodeGoModelOverride) {
  const contextWindow = m.context_length ?? m.context_window ?? override.contextWindow;
  return {
    id: m.id,
    name: m.name ?? displayName(m.id, nameFromSlug(m.id)),
    provider: "bifrost",
    baseUrl: BIFROST_BASE,
    api: "openai-completions" as const,
    reasoning: override.reasoning,
    ...(override.reasoning ? { thinkingLevelMap: override.thinkingLevelMap ?? inferThinkingLevels(m) } : {}),
    input: [...override.input],
    cost: openCodeGoCost(m, override),
    contextWindow,
    maxTokens: m.max_output_tokens ?? override.maxTokens,
    ...(override.compat ? { compat: override.compat } : {}),
  };
}

/** Converts Bifrost's per-token prices to Pi's per-million rates, retaining tier metadata. */
function openCodeGoCost(m: ModelEntry, override: OpenCodeGoModelOverride): OpenCodeGoModelOverride["cost"] {
  return {
    ...override.cost,
    input: pricePerMillion(m.pricing?.prompt) ?? override.cost.input,
    output: pricePerMillion(m.pricing?.completion) ?? override.cost.output,
    cacheRead: pricePerMillion(m.pricing?.input_cache_read) ?? override.cost.cacheRead,
    cacheWrite: pricePerMillion(m.pricing?.input_cache_write) ?? override.cost.cacheWrite,
  };
}

function pricePerMillion(pricePerToken?: string): number | undefined {
  if (pricePerToken === undefined) return undefined;
  const parsed = Number(pricePerToken);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed * 1_000_000 : undefined;
}

// 0 for ids that should float to the top of the picker (lmstudio/*), 1
// otherwise. Keep this a numeric comparator so Array.sort stays stable.
function rank(id: string): number {
  return id.startsWith("lmstudio/") ? 0 : 1;
}

// Names shown by Pi's /model and by T3. `id` stays the exact Bifrost slug, and
// both pickers search it too. In order of preference a model is named by its
// own provider, by another provider that lists the same model, or by its slug.
// Bifrost forwards OpenRouter's names but drops Venice's, so those come from
// Venice's public model list (no key needed).
const VENICE_MODELS_URL = "https://api.venice.ai/api/v1/models?type=text";
const VENICE_TIMEOUT_MS = 5000;

// Shown after the model name, so keep them short: T3 cuts long names at the end.
// A provider missing here is spelled out from its slug.
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "AN",
  codex: "CX",
  deepseek: "DS",
  lmstudio: "LM",
  nanogpt: "NG",
  nvidia: "NV",
  ollama: "OL",
  "opencode-go": "OG",
  "opencode-zen": "OC",
  openrouter: "OR",
  tinfoil: "TF",
  venice: "VN",
  "venice-e2ee": "VN E2EE",
};

// Words whose casing is not just a capital first letter.
const WORDS: Record<string, string> = {
  deepseek: "DeepSeek", e2ee: "E2EE", glm: "GLM", gpt: "GPT", mimo: "MiMo", minimax: "MiniMax",
  nvidia: "NVIDIA", openai: "OpenAI", oss: "OSS", tee: "TEE", tts: "TTS", vl: "VL",
};

async function fetchVeniceNames(signal: AbortSignal): Promise<Map<string, string>> {
  try {
    const res = await fetch(VENICE_MODELS_URL, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(VENICE_TIMEOUT_MS)]),
    });
    if (!res.ok) return new Map();
    const list = (await res.json()) as { data?: Array<{ id: string; model_spec?: { name?: string } }> };
    return new Map((list.data ?? []).flatMap(m => (m.model_spec?.name ? [[m.id, m.model_spec.name]] : [])));
  } catch {
    return new Map(); // Names then come from the slug until the next refresh.
  }
}

/** The name to show for every model, by id. */
function displayNames(models: ModelEntry[], veniceNames: Map<string, string>): Map<string, string> {
  const official = new Map<string, string>();
  for (const { id, name } of models) {
    // "DeepSeek: DeepSeek V4.1 Flash" -> "DeepSeek V4.1 Flash"
    const own = name?.replace(/^(?!Preset)[^:]+: /, "")
      ?? (/^venice(-e2ee)?\//.test(id) ? veniceNames.get(slugOf(id)) : undefined);
    if (own) official.set(id, own);
  }
  // OpenRouter last, so its spelling wins for models that several providers name.
  const byModel = new Map<string, string>();
  for (const [id, name] of [...official].sort(([a], [b]) => fromOpenRouter(a) - fromOpenRouter(b))) {
    if (!id.includes(":")) byModel.set(modelKey(id), name);
  }

  const names = models.map(({ id }) => {
    const variant = id.split(":").slice(1).join(" ");
    const shared = byModel.get(modelKey(id));
    let name = official.get(id) ?? (shared ? shared + (variant && ` (${variant})`) : nameFromSlug(id));
    // Where a model runs matters as much as which one it is.
    if (id.startsWith("venice/e2ee-")) name += " E2EE";
    if (/\/TEE\//.test(id)) name += " (TEE)";
    return displayName(id, name);
  });
  const uses = new Map<string, number>();
  for (const name of names) uses.set(name, (uses.get(name) ?? 0) + 1);

  return new Map(models.map(({ id }, i) => {
    if (uses.get(names[i]) === 1) return [id, names[i]];
    // One provider lists the same model from several authors: name the author.
    const author = id.split("/").slice(1, -1).join("/");
    return [id, displayName(id, nameFromSlug(id) + (author && ` (${author})`))];
  }));
}

// Pi runs an apiKey that starts with "!" through a shell.
function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function fromOpenRouter(id: string): number {
  return id.startsWith("openrouter/") ? 1 : 0;
}

function displayName(id: string, name: string): string {
  const provider = providerOf(id);
  return `${name} · ${PROVIDER_LABELS[provider] ?? nameFromSlug(provider)}`;
}

function slugOf(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1);
}

// "openrouter/z-ai/glm-5.3:free" and "tinfoil/glm-5-3" are both "glm-5-3".
function modelKey(id: string): string {
  return slugOf(id).split(":")[0].toLowerCase().replace(/[._]/g, "-");
}

// "tinfoil/deepseek-v4-1-flash-1214" -> "DeepSeek V4.1 Flash 1214"
function nameFromSlug(id: string): string {
  const [slug, ...variant] = slugOf(id).split(":");
  const words = slug
    .replace(/^e2ee-/, "") // Shown by the provider label or the E2EE suffix.
    // Slugs often spell 4.1 as 4-1. The month and day of 2024-11-20 are not a version.
    .replace(/(?<=^|[-_])(?<!\d{4}-)([a-z]*\d{1,2})[-_](\d{1,2})(?=[-_]|$)/gi, "$1.$2")
    .match(/\d{4}-\d{2}-\d{2}|[^-_]+/g) ?? [slug];
  const name = words.map(word => WORDS[word.toLowerCase()]
    ?? (/^[a-z]?\d[\d.]*[a-z]?$/i.test(word) ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)));
  return name.join(" ") + (variant.length ? ` (${variant.join(" ")})` : "");
}

function supportsReasoning(m: ModelEntry): boolean {
  // Structured signal first: the native endpoint mirrors OpenRouter's
  // supported_parameters ("reasoning"/"reasoning_effort") and, for some
  // providers, a reasoning block with supported_efforts.
  const params = m.supported_parameters ?? [];
  if (m.reasoning || params.includes("reasoning_effort") || params.includes("reasoning")) {
    return true;
  }
  // Thin providers (nanogpt, lmstudio, …) carry no capability fields, so
  // fall back to the name heuristic. Deliberately does NOT match a bare
  // "deep" — that false-positives on "deepseek" (the non-reasoning
  // deepseek-v* chat models) and causes pi to send an OpenAI-reasoning-style
  // `developer` role message that most openai-completions passthroughs
  // (including bifrost's deepseek route) reject with a 400.
  if (m.id.startsWith("codex/")) return true;
  return /nemotron|reasoner|reasoning|thinking|deepseek-r\d|\bo1\b|\bo3\b/i.test(m.id);
}

// Maps pi thinking levels to upstream effort strings. Structured effort list
// wins (null hides levels the model doesn't advertise); otherwise default to
// the OpenAI low/medium/high convention used by openai-completions providers.
function inferThinkingLevels(m: ModelEntry): ThinkingLevelMap {
  const efforts = m.reasoning?.supported_efforts;
  if (efforts && efforts.length > 0) {
    const available = new Set(efforts);
    const map: ThinkingLevelMap = {};
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      map[level] = available.has(level) ? level : null;
    }
    return map;
  }
  return { minimal: "minimal", low: "low", medium: "medium", high: "high" };
}

function supportsImages(m: ModelEntry): boolean {
  return m.architecture?.input_modalities?.includes("image") ?? false;
}
