import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from harbor.models.agent.context import AgentContext

import spectra_agent


class FakeExecResult:
    def __init__(self, stdout: str = "", stderr: str = "", return_code: int = 0):
        self.stdout = stdout
        self.stderr = stderr
        self.return_code = return_code


class FakeEnvironment:
    default_user = "root"

    def __init__(self, stdout_jsonl: str):
        self.stdout_jsonl = stdout_jsonl
        self.uploads: dict[str, bytes] = {}
        self.execs: list[dict[str, object]] = []

    async def upload_file(self, source: Path, destination: str) -> None:
        self.uploads[destination] = Path(source).read_bytes()

    async def exec(
        self,
        command: str,
        env: dict[str, str] | None = None,
        user: str | None = None,
        timeout_sec: float | None = None,
        **_kwargs: object,
    ) -> FakeExecResult:
        self.execs.append(
            {"command": command, "env": env, "user": user, "timeout_sec": timeout_sec}
        )
        if command == "pwd":
            return FakeExecResult("/app\n")
        if "test -s /etc/ssl/certs/ca-certificates.crt" in command:
            return FakeExecResult()
        if "test -x /installed-agent/branchcut" in command:
            return FakeExecResult()
        if "/installed-agent/spectra run" in command:
            return FakeExecResult(stdout=self.stdout_jsonl)
        return FakeExecResult()

    def is_path_mounted(self, _remote_path: str, _host_path: Path) -> bool:
        return True


def completed_jsonl() -> str:
    events = [
        {"type": "event", "event": {"type": "turn_start"}},
        {
            "type": "event",
            "event": {
                "type": "tool_execution_start",
                "toolName": "read",
            },
        },
        {
            "type": "event",
            "event": {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "key=secret-value"}],
                    "usage": {
                        "input": 10,
                        "cacheRead": 2,
                        "cacheWrite": 0,
                        "output": 3,
                        "totalTokens": 15,
                        "cost": {"total": 0.001},
                    },
                },
            },
        },
        {"type": "terminal", "status": "completed", "turns": 1, "sessionId": "fixture"},
    ]
    return "\n".join(json.dumps(event) for event in events) + "\n"


class SpectraAgentTests(unittest.TestCase):
    def test_collect_secret_values_walks_provider_credentials(self) -> None:
        secrets = spectra_agent.collect_secret_values(
            {
                "opencode-go": {
                    "type": "api",
                    "key": "super-secret-key",
                    "nested": [{"token": "nested-secret"}],
                },
                "public": {"label": "not-a-secret"},
            }
        )
        self.assertIn("super-secret-key", secrets)
        self.assertIn("nested-secret", secrets)
        self.assertNotIn("not-a-secret", secrets)

    def test_redaction_covers_known_values_headers_and_json_lines(self) -> None:
        text = (
            "super-secret-key Bearer abcdefghijklmnop "
            "sk-abcdefghijklmnop Authorization: Bearer abcdefghijklmnop"
        )
        redacted = spectra_agent.redact_text(text, ["super-secret-key"])
        self.assertNotIn("super-secret-key", redacted)
        self.assertNotIn("abcdefghijklmnop", redacted)
        value = spectra_agent.redact_value(
            {"api_key": "super-secret-key", "message": "super-secret-key"},
            ["super-secret-key"],
        )
        self.assertEqual(
            value,
            {"api_key": "[REDACTED]", "message": "[REDACTED]"},
        )
        line = spectra_agent.redact_json_line(
            '{"api_key":"super-secret-key","value":1}',
            ["super-secret-key"],
        )
        self.assertNotIn("super-secret-key", line)

    def test_parse_spectra_output_extracts_metrics_and_redacts_events(self) -> None:
        parsed = spectra_agent.parse_spectra_output(completed_jsonl(), ["secret-value"])
        self.assertEqual(parsed["turns"], 1)
        self.assertEqual(parsed["calls"], 1)
        self.assertEqual(parsed["metrics"]["totalTokens"], 15)
        self.assertEqual(parsed["metrics"]["costUsd"], 0.001)
        self.assertNotIn("secret-value", parsed["sanitizedText"])
        self.assertIn("[REDACTED]", parsed["sanitizedText"])

    def test_configure_and_run_keep_credentials_out_of_commands_and_logs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="spectra-harbor-test-") as directory:
            root = Path(directory)
            auth_file = root / "auth.json"
            auth_file.write_text(
                json.dumps(
                    {
                        "opencode-go": {
                            "type": "api",
                            "key": "secret-value",
                        }
                    }
                ),
                encoding="utf-8",
            )
            logs_dir = root / "logs"
            agent = spectra_agent.SpectraAgent(
                logs_dir=logs_dir,
                model_name="opencode-go/deepseek-v4.1-flash",
                max_turns=4,
                max_time_ms=120_000,
                agent="build",
                binary_path=str(root / "spectra"),
                branchcut_binary=str(root / "branchcut"),
                auth_file=str(auth_file),
                approval_mode="yolo",
            )
            environment = FakeEnvironment(completed_jsonl())
            context = AgentContext()

            asyncio.run(agent.configure(environment))
            asyncio.run(agent.run("write the answer", environment, context))

            uploaded_auth = environment.uploads["/installed-agent/spectra-home/auth.json"]
            self.assertIn(b"secret-value", uploaded_auth)
            main_call = next(
                entry
                for entry in environment.execs
                if "/installed-agent/spectra run" in str(entry["command"])
            )
            command = str(main_call["command"])
            self.assertIn("--model opencode-go/deepseek-v4.1-flash", command)
            self.assertIn("--max-turns 4", command)
            self.assertIn("--jsonl", command)
            self.assertNotIn("secret-value", command)
            env = main_call["env"]
            self.assertEqual(env["SPECTRA_HOME"], "/installed-agent/spectra-home")
            self.assertIn('"approvalMode":"yolo"', env["SPECTRA_CONFIG"])
            spectra_config = json.loads(env["SPECTRA_CONFIG"])
            self.assertEqual(
                spectra_config["permission"]["external_directory"]["*"],
                "allow",
            )
            self.assertNotIn("secret-value", json.dumps(env))

            self.assertEqual(context.metadata["spectra"]["status"], "completed")
            self.assertEqual(context.metadata["spectra"]["metrics"]["totalTokens"], 15)
            self.assertEqual(context.cost_usd, 0.001)
            self.assertEqual(context.n_cache_tokens, 2)
            log = (logs_dir / "spectra.jsonl").read_text(encoding="utf-8")
            self.assertNotIn("secret-value", log)
            self.assertIn("[REDACTED]", log)

    def test_unknown_approval_mode_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="spectra-harbor-test-") as directory:
            with self.assertRaises(ValueError):
                spectra_agent.SpectraAgent(
                    logs_dir=Path(directory),
                    model_name="opencode-go/deepseek-v4.1-flash",
                    approval_mode="unsafe",
                )


if __name__ == "__main__":
    unittest.main()
