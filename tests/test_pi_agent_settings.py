"""python3 -m unittest discover -s tests"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "run_onchange_after_pi-agent-settings.py"


class PiAgentSettingsTest(unittest.TestCase):
    def test_enforces_shared_settings_once_and_keeps_pi_state(self):
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / ".pi/agent/settings.json"

            def run():
                subprocess.run([sys.executable, SCRIPT, "--if-changed"], env={**os.environ, "HOME": home}, check=True)
                return json.loads(path.read_text())

            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({"lastChangelogVersion": "1.6.0", "defaultModel": "old",
                                        "packages": ["npm:pi-mcp-adapter"], "extensions": ["-builtin:mcp"]}))
            first = run()
            self.assertEqual(first["defaultModel"], "tinfoil/deepseek-v4-1-flash")
            self.assertEqual(first["lastChangelogVersion"], "1.6.0")
            self.assertNotIn("npm:pi-mcp-adapter", first["packages"])
            self.assertNotIn("-builtin:mcp", first["extensions"])

            # A model picked in Pi stays until the shared settings change again.
            path.write_text(json.dumps({**first, "defaultModel": "picked"}))
            self.assertEqual(run()["defaultModel"], "picked")


if __name__ == "__main__":
    unittest.main()
