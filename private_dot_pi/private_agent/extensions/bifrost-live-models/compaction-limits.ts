import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const COMPACT_AT_TOKENS = 200_000;
const PI_DEFAULT_RESERVE_TOKENS = 16_384;

/**
 * Makes Pi's own auto-compaction start at 200K tokens for every Bifrost model
 * with a larger window. By default it waits until the window is nearly full, so
 * a 1M model would re-send up to ~1M tokens on every step. Pi has no setting for
 * all models at once, only `compaction.modelOverrides` per exact model.
 *
 * Do not compact from an extension with ctx.compact() instead: it aborts the
 * running task and never resumes it.
 *
 * Pi reads its settings before it loads extensions, so a new model gets its
 * limit from the next Pi start.
 */
export function syncCompactionLimits(settingsPath: string, models: readonly { id: string; contextWindow: number }[]) {
  try {
    const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
    const current = settings.compaction?.modelOverrides ?? {};
    const wanted = Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith("bifrost/")));
    for (const { id, contextWindow } of models) {
      const reserveTokens = contextWindow - COMPACT_AT_TOKENS;
      // Pi's default already compacts smaller windows before 200K.
      if (reserveTokens > PI_DEFAULT_RESERVE_TOKENS) wanted[`bifrost/${id}`] = { ...current[`bifrost/${id}`], reserveTokens };
    }
    if (JSON.stringify(current) === JSON.stringify(wanted)) return;

    settings.compaction = { ...settings.compaction, modelOverrides: wanted };
    const temporary = `${settingsPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, settingsPath);
  } catch (error) {
    // Never lose the model list over this, nor overwrite settings we cannot read.
    console.error(`bifrost-live-models: could not set the 200K compaction limits: ${error}`);
  }
}
