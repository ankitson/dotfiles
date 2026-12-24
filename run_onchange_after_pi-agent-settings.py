#!/usr/bin/env python3
"""Update ~/.pi/agent/settings.json after its managed source changes.

Pi writes runtime state such as lastChangelogVersion to the same file. Preserve
that while enforcing the repo-owned model, provider, package, and extension
settings.

chezmoi runs this when the file changes. Machines that only pull this repo
(dotfiles-pull.timer) run it with --if-changed, which does the same.
"""
import hashlib
import json
import os
import sys
from pathlib import Path

HOME = Path.home()
SETTINGS_PATH = HOME / ".pi" / "agent" / "settings.json"
APPLIED_PATH = HOME / ".local" / "state" / "pi-agent-settings.sha256"
PI_PACKAGE = "node_modules/@earendil-works/pi-coding-agent"

MANAGED = {
    "defaultProvider": "bifrost",
    "defaultModel": "tinfoil/deepseek-v4-1-flash",
    "defaultThinkingLevel": "high",
    # Pi's 300 s default fails requests that wait longer for a first byte, and
    # slow Bifrost providers (Venice e2ee models) can exceed that.
    "httpIdleTimeoutMs": 900000,
    "packages": [
        "git:github.com/badlogic/pi-doom",
        "npm:pi-subagents",
        "npm:pi-goal-x",
        "npm:pi-web-access",
    ],
}


def pi_examples():
    """Pi's bundled example extensions, wherever npm installed it on this machine."""
    roots = [HOME / ".local/lib", Path("/usr/local/lib"), Path("/usr/lib")]
    root = next((r for r in roots if (r / PI_PACKAGE).is_dir()), roots[0])
    return root / PI_PACKAGE / "examples/extensions"


def managed_settings():
    examples = pi_examples()
    managed = {**MANAGED, "extensions": [str(examples / "tools.ts"), str(examples / "plan-mode/index.ts")]}
    if Path("/mnt/host/home/ankit").exists():
        managed["sessionDir"] = "/mnt/host/home/ankit/.pi/agent/sessions"
    return managed


def deep_merge(base, overlay):
    out = dict(base)
    for key, value in overlay.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".new")
    tmp.write_text(text, encoding="utf-8")
    tmp.chmod(0o600)
    os.replace(tmp, path)


def main():
    managed = managed_settings()
    digest = hashlib.sha256(json.dumps(managed, sort_keys=True).encode()).hexdigest()
    applied = APPLIED_PATH.read_text().strip() if APPLIED_PATH.exists() else ""
    if "--if-changed" in sys.argv and applied == digest:
        return
    raw = SETTINGS_PATH.read_text(encoding="utf-8") if SETTINGS_PATH.exists() else ""
    write(SETTINGS_PATH, json.dumps(deep_merge(json.loads(raw) if raw.strip() else {}, managed), indent=2) + "\n")
    write(APPLIED_PATH, digest + "\n")


if __name__ == "__main__":
    main()
