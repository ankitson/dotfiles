# Hetzner Beads installation repair — 2026-11-29

The dotfiles setup had copied the `~/toolbox/bin/bd` wrapper and linked it from `~/.local/bin/bd`, but did not install the underlying Beads executable. Every invocation failed with exit 127 and `bd wrapper: could not find the real bd on PATH`.

Installed the official stable Linux amd64 Beads 1.3.4 binary at `/usr/local/bin/bd`, after verifying its SHA-256 against the GitHub release asset digest. The existing wrapper remains first on PATH and finds the native executable later in PATH. Future toolbox-link refreshes do not overwrite the native binary.

The release includes embedded Dolt support. No standalone Dolt CLI, database daemon, new listening port, source build, or service restart was needed.

## Validation

A disposable Git repository passed `bd init`, create, list, ready, close and show. The init test went through the normal wrapper without an explicit `--skip-agents` argument, and confirmed that no AGENTS.md was generated. Its database used embedded Dolt. The temporary repository was deleted after the test.

Fresh Bash login resolves `bd --version` to `bd version 1.3.4 (7ef2fd05e)`. Existing toolbox issue JSONL, metadata, configuration, interactions and the global AGENTS.md retained their original hashes. No existing workspace database was opened or migrated for testing. All three monitor timers and the Omnigent host service remain active; approximately 2.4 GiB RAM remained available.

The binary location follows the existing wrapper's PATH search, so no source-code or shell-config changes were required. This fixes the executable installation; it does not import database contents into checkouts that only contain Beads metadata/exports.

Reference: [Official Beads v1.3.4 release](https://github.com/gastownhall/beads/releases/tag/v1.3.4).
