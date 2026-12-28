/**
 * compact-at-threshold: auto-compact once context passes a fixed token count
 * (default 200K), instead of pi's built-in "contextWindow - reserveTokens"
 * trigger, which on 1M-context models (e.g. tinfoil/glm-5-3) only fires near
 * ~1M tokens. Each turn re-sends the full context, so a 600K session costs
 * ~$0.30/turn cached and ~$1.10 on a cache miss.
 *
 * Applies to all models, including GPT and Claude: in pi those have ~1M
 * windows and pi does no provider-side compaction for them. Models whose
 * window is small enough are compacted earlier by pi's built-in trigger.
 *
 * Do not use ctx.compact() here. It is pi's manual /compact: it aborts the
 * running agent and never resumes it, so a long task stopped dead at 200K (T3
 * showed "Interrupted: Stopped by the provider"). Returning a compaction entry
 * from turn_end keeps the run alive, and pi goes on to the next request itself.
 *
 * Overrides (env): PI_COMPACT_AT_TOKENS=<n>  (0 disables this extension)
 *                  PI_COMPACT_EXEMPT_GPT_CLAUDE=1  (leave GPT/Claude on pi's
 *                  built-in trigger; gpt-oss is never exempt)
 */
import {
  compact,
  DEFAULT_COMPACTION_SETTINGS,
  type ExtensionAPI,
  type ExtensionContext,
  type FileOperations,
  findCutPoint,
} from "@earendil-works/pi-coding-agent";

const COMPACT_AT_TOKENS = Number(process.env.PI_COMPACT_AT_TOKENS ?? 200_000);
const EXEMPT_GPT_CLAUDE = process.env.PI_COMPACT_EXEMPT_GPT_CLAUDE === "1";
// After a failed (or ineffective) compaction, wait for this much more growth before retrying.
const RETRY_AFTER_GROWTH_TOKENS = 50_000;
const SUMMARY_RETRY = { enabled: true, maxRetries: 3, baseDelayMs: 2_000 };

const EXEMPT_PROVIDERS = new Set(["anthropic", "openai", "openai-codex"]);
// Matches ".../claude-*" and ".../gpt-*" anywhere in the id, but not "gpt-oss-*".
const EXEMPT_MODEL_ID = /(^|[/:])(claude|gpt-(?!oss))/i;

function isExemptModel(ctx: ExtensionContext): boolean {
  const model = ctx.model;
  if (!model) return true;
  if (!EXEMPT_GPT_CLAUDE) return false;
  return EXEMPT_PROVIDERS.has(model.provider) || EXEMPT_MODEL_ID.test(model.id);
}

/** Files read and changed so far, including those recorded by the previous compaction. */
function collectFileOperations(messages: any[], previousDetails: any): FileOperations {
  const files: FileOperations = {
    read: new Set(previousDetails?.readFiles ?? []),
    written: new Set(),
    edited: new Set(previousDetails?.modifiedFiles ?? []),
  };
  const setByTool: Record<string, Set<string>> = { read: files.read, write: files.written, edit: files.edited };
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "toolCall" && typeof block.arguments?.path === "string") {
        setByTool[block.name]?.add(block.arguments.path);
      }
    }
  }
  return files;
}

/** Same selection as pi's own prepareCompaction(), which pi does not export. */
function prepareThresholdCompaction(ctx: ExtensionContext, tokensBefore: number) {
  const entries = ctx.sessionManager.buildSessionProjection().entries;
  const sources = entries.map((entry) => entry.sourceEntry);
  const previousIndex = entries.findIndex((entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0);
  const previous = sources[previousIndex] as any;
  const start = previousIndex + 1;
  const { keepRecentTokens } = DEFAULT_COMPACTION_SETTINGS;
  const cut = findCutPoint(sources, start, sources.length, keepRecentTokens);
  const firstKept = sources[cut.firstKeptEntryIndex];
  if (!firstKept) return undefined;

  // System messages are prompt state; pi replays them from the compaction entry.
  const conversation = (from: number, to: number) =>
    entries.slice(from, to)
      .filter((entry) => entry.sourceEntry.type !== "compaction")
      .flatMap((entry) => entry.messages)
      .filter((message) => message.role !== "system");
  const messagesToSummarize = conversation(start, cut.isSplitTurn ? cut.turnStartIndex : cut.firstKeptEntryIndex);
  const turnPrefixMessages = cut.isSplitTurn ? conversation(cut.turnStartIndex, cut.firstKeptEntryIndex) : [];
  if (messagesToSummarize.length + turnPrefixMessages.length === 0) return undefined;

  return {
    firstKeptEntryId: firstKept.id,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn: cut.isSplitTurn,
    tokensBefore,
    previousSummary: previous?.summary as string | undefined,
    fileOps: collectFileOperations([...messagesToSummarize, ...turnPrefixMessages], previous?.details),
    settings: DEFAULT_COMPACTION_SETTINGS,
  };
}

export default function (pi: ExtensionAPI) {
  if (!Number.isFinite(COMPACT_AT_TOKENS) || COMPACT_AT_TOKENS <= 0) return;

  let lastAttemptTokens: number | undefined;

  pi.on("turn_end", async (event, ctx) => {
    const model = ctx.model;
    if (!model || isExemptModel(ctx) || event.outcome !== "completed") return;
    if (event.entries.some((entry) => entry.type === "compaction")) return;

    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null) return;
    if (tokens <= COMPACT_AT_TOKENS) {
      lastAttemptTokens = undefined;
      return;
    }
    if (lastAttemptTokens !== undefined && tokens < lastAttemptTokens + RETRY_AFTER_GROWTH_TOKENS) return;
    lastAttemptTokens = tokens;

    const preparation = prepareThresholdCompaction(ctx, tokens);
    if (!preparation) return;

    const notify = (text: string, level: "info" | "error") => {
      if (ctx.hasUI) ctx.ui.notify(text, level);
    };
    notify(
      `Context ${Math.round(tokens / 1000)}K > ${COMPACT_AT_TOKENS / 1000}K on ${model.provider}/${model.id}: compacting`,
      "info",
    );
    try {
      const result = await compact(
        preparation, model, undefined, undefined, undefined, ctx.signal, pi.getThinkingLevel(),
        (summaryModel, context, options) => ctx.modelRegistry.streamSimple(summaryModel, context, options),
        undefined, SUMMARY_RETRY,
      );
      if (ctx.signal?.aborted) return;
      notify("Compaction completed, continuing", "info");
      const { summary, firstKeptEntryId, details, usage } = result;
      return { entries: [...event.entries, { type: "compaction" as const, summary, firstKeptEntryId, details, usage }] };
    } catch (error) {
      // The user pressed stop: pi ends the run by itself.
      if (ctx.signal?.aborted) return;
      // Carry on uncompacted rather than stopping the task; retried after more growth.
      notify(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });
}
