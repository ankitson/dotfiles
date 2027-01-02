"""Unit tests ensuring global agent instruction symlinks and chezmoi guards stay clean."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_TARGET = "{{ .chezmoi.homeDir }}/.config/agents/AGENTS.md"


class AgentSymlinkLayoutTest(unittest.TestCase):
    def test_each_harness_symlinks_to_single_neutral_global_file(self):
        expected_links = [
            "private_dot_claude/symlink_CLAUDE.md.tmpl",
            "private_dot_codex/symlink_AGENTS.md.tmpl",
            "private_dot_pi/private_agent/symlink_AGENTS.md.tmpl",
            "private_dot_gemini/symlink_GEMINI.md.tmpl",
            "private_dot_config/opencode/symlink_AGENTS.md.tmpl",
        ]
        for rel in expected_links:
            path = ROOT / rel
            self.assertTrue(path.exists(), f"missing {rel}")
            self.assertEqual(path.read_text(encoding="utf-8").strip(), EXPECTED_TARGET, rel)

    def test_no_home_root_or_redundant_instruction_symlinks(self):
        forbidden = [
            "symlink_AGENTS.md.tmpl",
            "private_dot_claude/symlink_AGENTS.md.tmpl",
            "private_dot_opencode/symlink_AGENTS.md.tmpl",
            "private_dot_gemini/symlink_AGENTS.md.tmpl",
            "AGENTS.env.md.tmpl",
            ".chezmoitemplates/desktop_linux_safety.md",
        ]
        for rel in forbidden:
            self.assertFalse((ROOT / rel).exists(), f"should not exist: {rel}")

    def test_antigravity_skills_personal_homeserver_v2_and_documents_ignore(self):
        skills_tmpl = ROOT / "private_dot_gemini/private_config/symlink_skills.tmpl"
        self.assertTrue(skills_tmpl.exists())
        self.assertEqual(skills_tmpl.read_text(encoding="utf-8").strip(), "{{ .chezmoi.homeDir }}/toolbox/skills")

        chezmoi_toml = (ROOT / ".chezmoi.toml.tmpl").read_text(encoding="utf-8")
        self.assertIn('eq $hostname "homeserver-v2-nixos"', chezmoi_toml)
        self.assertIn('$identity = "personal"', chezmoi_toml)

        ignore = (ROOT / ".chezmoiignore.tmpl").read_text(encoding="utf-8")
        self.assertIn("\nDocuments\n", ignore)

    def test_pi_prompt_template_symlinks(self):
        expected = "{{ .chezmoi.homeDir }}/toolbox/babel-prompts"
        for rel in (
            "private_dot_config/private_pi/symlink_prompts.tmpl",
            "private_dot_pi/private_agent/symlink_prompts.tmpl",
        ):
            path = ROOT / rel
            self.assertTrue(path.exists(), f"missing {rel}")
            self.assertEqual(path.read_text(encoding="utf-8").strip(), expected, rel)


if __name__ == "__main__":
    unittest.main()
