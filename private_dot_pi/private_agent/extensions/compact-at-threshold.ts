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
 * Overrides (env): PI_COMPACT_AT_TOKENS=<n>  (0 disables this extension)
 *                  PI_COMPACT_EXEMPT_GPT_CLAUDE=1  (leave GPT/Claude on pi's
 *                  built-in trigger; gpt-oss is never exempt)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const COMPACT_AT_TOKENS = Number(process.env.PI_COMPACT_AT_TOKENS ?? 200_000);
const EXEMPT_GPT_CLAUDE = process.env.PI_COMPACT_EXEMPT_GPT_CLAUDE === "1";
// After a failed (or ineffective) compaction, wait for this much more growth before retrying.
const RETRY_AFTER_GROWTH_TOKENS = 50_000;

const EXEMPT_PROVIDERS = new Set(["anthropic", "openai", "openai-codex"]);
// Matches ".../claude-*" and ".../gpt-*" anywhere in the id, but not "gpt-oss-*".
const EXEMPT_MODEL_ID = /(^|[/:])(claude|gpt-(?!oss))/i;

function isExemptModel(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	if (!model) return true;
	if (!EXEMPT_GPT_CLAUDE) return false;
	return EXEMPT_PROVIDERS.has(model.provider) || EXEMPT_MODEL_ID.test(model.id);
}

export default function (pi: ExtensionAPI) {
	if (!Number.isFinite(COMPACT_AT_TOKENS) || COMPACT_AT_TOKENS <= 0) return;

	let compacting = false;
	let lastAttemptTokens: number | undefined;

	pi.on("turn_end", (_event, ctx) => {
		if (compacting || isExemptModel(ctx)) return;

		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null) return;
		if (tokens <= COMPACT_AT_TOKENS) {
			lastAttemptTokens = undefined;
			return;
		}
		if (lastAttemptTokens !== undefined && tokens < lastAttemptTokens + RETRY_AFTER_GROWTH_TOKENS) return;

		compacting = true;
		lastAttemptTokens = tokens;
		const label = `${ctx.model?.provider}/${ctx.model?.id}`;
		if (ctx.hasUI) {
			ctx.ui.notify(`Context ${Math.round(tokens / 1000)}K > ${COMPACT_AT_TOKENS / 1000}K on ${label}: compacting`, "info");
		}
		ctx.compact({
			onComplete: () => {
				compacting = false;
				if (ctx.hasUI) ctx.ui.notify("Compaction completed", "info");
			},
			onError: (error) => {
				compacting = false;
				if (ctx.hasUI) ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
			},
		});
	});
}
