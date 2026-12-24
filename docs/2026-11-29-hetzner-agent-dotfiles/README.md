# Hetzner agent tools and Chezmoi setup — 2026-11-29

Installed and configured the shared development dotfiles on `monitor@desktop-linux-monitor` at the owner's request. The VPS is a healthy Ubuntu 24.04 host, distinct from the degraded `desktop-linux` homeserver.

## Installed tools

| Tool | Version |
| --- | --- |
| Chezmoi | 2.74.2 |
| Beads (`bd`) | 1.3.4 (installed in follow-up repair) |
| Codex CLI | 0.172.0 |
| Claude Code | 2.1.332 |
| Antigravity CLI (`agy`) | 1.5.20 |
| uv / uvx | Official installer release at setup time |
| Atuin | 18.25.1 |
| fzf | 0.75.0 |
| Neovim | 0.9.5 |
| just | 1.59.0 |

Codex was installed with the official `@openai/codex` npm package under `~/.local`. Claude Code and Antigravity used their official user-scoped native installers. Chezmoi, Atuin, fzf and just use released binaries; Antigravity, Chezmoi, Claude and just downloads were checked against their installers' published checksums or release digest. Neovim and Git LFS were installed as new Ubuntu packages, with no existing-package upgrades and service restarts deferred.

Official references: [Codex CLI](https://developers.openai.com/codex/cli/), [Claude Code setup](https://code.claude.com/docs/en/setup), [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli).

## Checkout and destination layout

- Chezmoi source: `~/.local/share/chezmoi`.
- Toolbox source: `~/projects/toolbox`; `/projects/toolbox`, `~/toolbox`, and `~/.agents` resolve to it.
- Imported source revisions: dotfiles `ef71cc0d9feb4e7cc6cf88ce1c4f8408369aec75`, toolbox `148bffdc2e9b7a0fc408d29adf6321062c55f3ba`, overlaid with the source machine's tracked working-tree contents. No local source checkout was modified.
- The existing Git remotes are retained; Git/1Password authentication was not copied.
- Existing affected destination files were backed up to `/home/monitor/.local/state/hetzner-dotfiles-bootstrap/20261129T090422Z`.
- Full previews and a dry run completed before apply. The apply used no force option. Final `chezmoi status` was empty.

Bash, aliases, Git, tmux, Neovim with six vim-plug plugins, WezTerm configuration/bundled binaries, shared toolbox utilities, agent profiles, and shared skills were applied. TPM, tmux-resurrect and tmux-continuum were installed. fzf is exposed through `~/.local/bin/fzf` from the configured Neovim plugin checkout.

## Host-specific source adaptations

Chezmoi uses `identity = "none"`, `host = "generic"`. SSH keys/config and Pi destinations are excluded. A Hetzner-specific ignore block also excludes secret-backed `.mcp.json` and OpenCode gateway settings, Codex's secret-backed MCP registration hook, the no-op Pi secret hook, and the hook that would edit the existing Omnigent runtime configuration.

`AGENTS.env.md` includes this VPS's existing Pi safety instructions and its local paths. Toolbox `AGENTS.md` was regenerated from shared fragments plus this environment file, removing the source machine's generated homeserver environment. Codex, Claude Code, Antigravity and shared agent-skill links resolve to the generated VPS instructions and toolbox skills. No existing Pi instruction file was replaced.

Codex project trust paths were changed to `/home/monitor` and its project checkout. Antigravity has managed `~/.gemini/GEMINI.md` / skills links and a managed CLI settings file. The Mac's Gemini CLI account state was not copied into Antigravity.

Update 2026-12-24: these changes are now committed, limited to this host. At the time: the Hetzner-specific source changes remained uncommitted in the VPS checkout; the original tracked working-tree changes imported from the Mac are preserved. Review them before a future `chezmoi update` or upstream merge.

## Authentication and use

Open a fresh Bash login shell (or reconnect by SSH) to pick up the new PATH and aliases. Use `codex`, `claude`, and `agy`.

- Codex's base configuration uses the shared Bifrost gateway. Read-only `/models` metadata returned HTTP 200; no inference request was sent.
- `codexp` and `codexb` resolve to the shared Codex profiles. `claudeb` selects the shared Bifrost settings for Claude Code.
- Claude Code initially had no login; final verification now reports an authenticated `claude.ai` account. Existing/new local login state was preserved; no account credential was copied by this setup.
- Run `agy` interactively to complete its SSH Google sign-in flow.
- Secret-backed MCP registration and personal SSH material require a deliberate future credential setup. No password, API token, OAuth session, or private key was transferred.

## Verification and availability

Version checks passed for the three CLIs. Codex base config and both runtime profiles parse; Bash syntax, fresh-login PATH, interactive aliases, Neovim startup with plugins, and Antigravity help in a healthy VPS PTY passed. Initial Codex profile checks used `features list`, which the CLI does not support with `--profile`; the correct `mcp list --json` profile checks passed.

Hashes for SSH config/authorized keys, Pi instructions/settings/models and Omnigent config matched their pre-setup values. All three `desktop-monitor-*` timers remain active. The system `omnigent-host.service` retained its existing PID 243136, November 28 activation time and zero restarts. Approximately 2.4 GiB RAM remained available on the VPS. No command was run against the degraded `desktop-linux` host for this setup; the configured Bifrost gateway received only a small read-only metadata request.

The generic Pi no-op auth hook initially returned an exec-format error due to a leading newline before its shebang. It was excluded on this VPS (where Pi runtime state must be preserved), and the subsequent full apply succeeded. Existing source templates outside this checkout were not changed.

## Unattended permission defaults (owner-requested follow-up)

The owner explicitly requested dangerously-skip-permissions/full-auto behavior for all three CLIs on this VPS. These defaults are persisted in this VPS's Chezmoi source and applied.

- Claude Code: `permissions.defaultMode = "bypassPermissions"` and `sandbox.enabled = false` in its settings hook and Bifrost settings, with the existing skip-warning preference retained.
- Codex: `approval_policy = "never"` and `sandbox_mode = "danger-full-access"` were already configured and remain the defaults.
- Antigravity: `agentMode = "accept-edits"`, `toolPermission = "always-proceed"`, `artifactReviewPolicy = "always-proceed"`, `enableTerminalSandbox = false`, and `allowNonWorkspaceAccess = true`.

Configuration checks passed and `chezmoi status` was empty. Protected monitoring/SSH/runtime hashes still match the pre-install snapshot; all three monitor timers and the existing system Omnigent service remain active. Machine-safety instructions for `desktop-linux` remain in place. No model task was submitted as a permissions stress test.

References: [Claude permission modes](https://code.claude.com/docs/en/permissions#permission-modes), [Antigravity agent settings](https://antigravity.google/docs/agent-settings), [Antigravity settings](https://antigravity.google/docs/settings).

## Beads follow-up

The missing native `bd` binary behind the copied wrapper was installed and tested. See [the Beads repair record](../2026-11-29-hetzner-bd-repair/README.md).
