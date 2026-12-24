import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register from "../private_dot_pi/private_agent/extensions/opencode-live-models.ts";

const saved = { ...process.env };
const dirs: string[] = [];
afterEach(() => {
  process.env = { ...saved };
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function registered(auth?: object, key?: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-"));
  dirs.push(dir);
  if (auth) writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENCODE_LIVE_MODELS_DISABLE;
  if (key) process.env.OPENCODE_API_KEY = key;
  else delete process.env.OPENCODE_API_KEY;
  const ids: string[] = [];
  register({ registerProvider: (id: string) => ids.push(id), on: () => {} } as any);
  return ids;
}

test("lists OpenCode models only on machines with an OpenCode key", () => {
  expect(registered()).toEqual([]);
  expect(registered({ deepseek: { type: "api_key" } })).toEqual([]);
  expect(registered({ opencode: { type: "api_key" } })).toEqual(["opencode"]);
  expect(registered(undefined, "test-key")).toEqual(["opencode"]);
});
