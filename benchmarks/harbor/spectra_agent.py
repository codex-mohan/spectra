"""Harbor adapter that runs Spectra's headless coding runtime in a task environment."""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import shlex
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable

from pydantic import Field

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext, ModelUsage

REMOTE_BINARY = "/installed-agent/spectra"
REMOTE_BRANCHCUT = "/installed-agent/branchcut"
REMOTE_HOME = "/installed-agent/spectra-home"
REMOTE_INSTRUCTION = "/installed-agent/instruction.txt"
REMOTE_AUTH = f"{REMOTE_HOME}/auth.json"

SENSITIVE_KEYS = {
    "authorization",
    "proxyauthorization",
    "xapikey",
    "apikey",
    "accesstoken",
    "refreshtoken",
    "authtoken",
    "clientsecret",
    "secret",
    "password",
    "credential",
    "credentials",
    "key",
    "token",
}

SECRET_PATTERNS = [
    re.compile(r"\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
    re.compile(
        r"((?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password)\b\s*[:=]\s*[\"']?))[^\s\"',;}]+",
        re.IGNORECASE,
    ),
    re.compile(r"(\bAuthorization\s*[:=]\s*[\"']?(?:Bearer\s+)?)[^\s\"',;}]+", re.IGNORECASE),
    re.compile(r"([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret)=)[^&#\s]+", re.IGNORECASE),
    re.compile(r"\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,})\b"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{12,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{12,}\b"),
    re.compile(r"\bocg_[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
]


class SpectraAgentOptions(InstalledAgentOptions):
    """Validated user-facing options accepted by Harbor for Spectra."""

    max_turns: int = Field(default=12, ge=1, le=100)
    max_time_ms: int = Field(default=180_000, ge=1_000, le=2_147_483_647)
    max_cost_usd: float | None = Field(default=None, ge=0)
    agent: str = Field(default="build", min_length=1)
    binary_path: str | None = None
    auth_file: str | None = None
    provider: str | None = None
    branchcut_binary: str | None = None
    approval_mode: str = Field(default="yolo", pattern="^(always-ask|write|yolo)$")


def _normalize_key(key: str) -> str:
    return re.sub(r"[^a-z0-9]", "", key.lower())


def redact_text(text: str, known_secrets: Iterable[str] = ()) -> str:
    output = text
    for secret in sorted({s for s in known_secrets if len(s) >= 4}, key=len, reverse=True):
        output = output.replace(secret, "[REDACTED]")
    for pattern in SECRET_PATTERNS:
        output = pattern.sub(
            lambda match: f"{match.group(1)}[REDACTED]" if match.lastindex and match.group(1) else "[REDACTED]",
            output,
        )
    return output


def redact_value(value: Any, known_secrets: Iterable[str] = ()) -> Any:
    if isinstance(value, str):
        return redact_text(value, known_secrets)
    if value is None or isinstance(value, (int, float, bool)):
        return value
    if isinstance(value, list):
        return [redact_value(item, known_secrets) for item in value]
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            if _normalize_key(str(key)) in SENSITIVE_KEYS:
                redacted[key] = "[REDACTED]"
            else:
                redacted[key] = redact_value(item, known_secrets)
        return redacted
    return value


def redact_json_line(line: str, known_secrets: Iterable[str] = ()) -> str:
    stripped = line.strip()
    if not stripped.startswith("{"):
        return redact_text(line, known_secrets)
    try:
        return json.dumps(redact_value(json.loads(stripped), known_secrets), separators=(",", ":"))
    except json.JSONDecodeError:
        return redact_text(line, known_secrets)


def collect_secret_values(value: Any) -> list[str]:
    secrets: set[str] = set()

    def visit(current: Any, sensitive: bool = False) -> None:
        if isinstance(current, str):
            if sensitive and len(current) >= 4:
                secrets.add(current)
            return
        if isinstance(current, list):
            for item in current:
                visit(item, sensitive)
            return
        if isinstance(current, dict):
            for key, item in current.items():
                visit(item, sensitive or _normalize_key(str(key)) in SENSITIVE_KEYS)

    visit(value)
    return sorted(secrets, key=len, reverse=True)


def _finite_number(value: Any) -> float:
    return float(value) if isinstance(value, (int, float)) and math.isfinite(value) else 0.0


def parse_spectra_output(raw: str, known_secrets: Iterable[str] = ()) -> dict[str, Any]:
    raw_lines = raw.splitlines()
    sanitized_lines: list[str] = []
    records: list[dict[str, Any]] = []
    parse_errors = 0

    for line in raw_lines:
        sanitized = redact_json_line(line, known_secrets)
        sanitized_lines.append(sanitized)
        if not sanitized.strip().startswith("{"):
            parse_errors += 1
            continue
        try:
            parsed = json.loads(sanitized)
            if isinstance(parsed, dict):
                records.append(parsed)
            else:
                parse_errors += 1
        except json.JSONDecodeError:
            parse_errors += 1

    metrics = {
        "inputTokens": 0,
        "cacheReadTokens": 0,
        "cacheWriteTokens": 0,
        "outputTokens": 0,
        "totalTokens": 0,
        "costUsd": None,
    }
    prompt_tokens = 0.0
    turns = 0
    calls = 0
    event_count = 0
    terminal: dict[str, Any] | None = None
    saw_cost = False
    cost_total = 0.0

    for record in records:
        if record.get("type") == "terminal":
            terminal = record
            continue
        if record.get("type") != "event" or not isinstance(record.get("event"), dict):
            continue
        event_count += 1
        event = record["event"]
        event_type = event.get("type")
        if event_type == "turn_start":
            turns += 1
        if event_type == "tool_execution_start":
            calls += 1
        if event_type != "message_end" or not isinstance(event.get("message"), dict):
            continue
        message = event["message"]
        if message.get("role") != "assistant" or not isinstance(message.get("usage"), dict):
            continue
        usage = message["usage"]
        input_tokens = _finite_number(usage.get("input"))
        cache_read = _finite_number(usage.get("cacheRead"))
        cache_write = _finite_number(usage.get("cacheWrite"))
        output_tokens = _finite_number(usage.get("output"))
        total_tokens = _finite_number(usage.get("totalTokens")) or (
            input_tokens + cache_read + cache_write + output_tokens
        )
        metrics["inputTokens"] += int(input_tokens)
        metrics["cacheReadTokens"] += int(cache_read)
        metrics["cacheWriteTokens"] += int(cache_write)
        metrics["outputTokens"] += int(output_tokens)
        metrics["totalTokens"] += int(total_tokens)
        input_uncached = usage.get("inputUncached")
        if isinstance(input_uncached, (int, float)):
            prompt_tokens += float(input_uncached) + cache_read + cache_write
        else:
            prompt_tokens += input_tokens + cache_read + cache_write
        cost = usage.get("cost")
        if isinstance(cost, dict) and isinstance(cost.get("total"), (int, float)):
            saw_cost = True
            cost_total += float(cost["total"])

    if turns == 0 and terminal and isinstance(terminal.get("turns"), int):
        turns = terminal["turns"]
    if saw_cost:
        metrics["costUsd"] = cost_total

    sanitized_text = "\n".join(sanitized_lines)
    if raw.endswith(("\n", "\r")):
        sanitized_text += "\n"
    return {
        "sanitizedText": sanitized_text,
        "records": records,
        "terminal": terminal,
        "metrics": metrics,
        "promptTokens": int(prompt_tokens),
        "turns": turns,
        "calls": calls,
        "eventCount": event_count,
        "parseErrors": parse_errors,
    }


class SpectraAgent(BaseInstalledAgent):
    """Run `spectra run --jsonl` inside a Harbor task environment."""

    capabilities = AgentCapabilities(windows=False, reasoning_effort=True)
    options_model = SpectraAgentOptions

    @staticmethod
    def name() -> str:
        return "spectra"

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        max_turns: int | str = 12,
        max_time_ms: int | str = 180_000,
        max_cost_usd: float | str | None = None,
        reasoning_effort: str = "none",
        agent: str = "build",
        binary_path: str | None = None,
        auth_file: str | None = None,
        provider: str | None = None,
        branchcut_binary: str | None = None,
        approval_mode: str = "yolo",
        **kwargs: Any,
    ) -> None:
        self._model_reference = model_name or os.environ.get(
            "SPECTRA_BENCH_MODEL", "opencode-go/deepseek-v4.1-flash"
        )
        if "/" in self._model_reference:
            parsed_provider, parsed_model = self._model_reference.split("/", 1)
        else:
            parsed_provider, parsed_model = provider or "opencode-go", self._model_reference
        self._provider = provider or parsed_provider
        self._model_id = parsed_model
        self._model_reference = f"{self._provider}/{self._model_id}"
        self._max_turns = int(max_turns)
        self._max_time_ms = int(max_time_ms)
        self._max_cost_usd = float(max_cost_usd) if max_cost_usd not in (None, "") else None
        if not 1 <= self._max_turns <= 100:
            raise ValueError("max_turns must be between 1 and 100")
        if not 1_000 <= self._max_time_ms <= 2_147_483_647:
            raise ValueError("max_time_ms must be between 1000 and 2147483647")
        if self._max_cost_usd is not None and (
            not math.isfinite(self._max_cost_usd) or self._max_cost_usd < 0
        ):
            raise ValueError("max_cost_usd must be a finite non-negative number")
        self._reasoning_effort = str(reasoning_effort or "none")
        self._agent_name = str(agent or "build")
        self._approval_mode = str(approval_mode)
        if self._approval_mode not in {"always-ask", "write", "yolo"}:
            raise ValueError("approval_mode must be always-ask, write, or yolo")
        if not self._agent_name.strip():
            raise ValueError("agent must not be empty")
        self._spectra_version = os.environ.get("SPECTRA_VERSION", "0.6.2")
        default_binary = Path(__file__).resolve().parent / "bin" / "spectra-linux-x64"
        self._binary_path = Path(
            binary_path or os.environ.get("SPECTRA_BENCH_BINARY") or default_binary
        ).expanduser()
        default_branchcut = Path(__file__).resolve().parent / "bin" / "branchcut-linux-x64"
        self._branchcut_path = Path(
            branchcut_binary
            or os.environ.get("SPECTRA_BENCH_BRANCHCUT_BINARY")
            or default_branchcut
        ).expanduser()
        default_auth = Path.home() / ".spectra" / "auth.json"
        self._auth_file = Path(
            auth_file or os.environ.get("SPECTRA_AUTH_FILE") or default_auth
        ).expanduser()
        self._known_secrets: list[str] = []
        super().__init__(logs_dir=logs_dir, model_name=self._model_reference, **kwargs)

    def version(self) -> str | None:
        return self._spectra_version

    def _safe_error(self, error: BaseException | str) -> str:
        return redact_text(str(error), self._known_secrets)

    def _load_selected_credential(self) -> tuple[dict[str, Any], list[str]]:
        try:
            auth = json.loads(self._auth_file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise RuntimeError(
                f"Spectra credential unavailable for provider '{self._provider}'."
            ) from None
        except (OSError, json.JSONDecodeError):
            raise RuntimeError(
                f"Spectra credential file could not be read for provider '{self._provider}'."
            ) from None

        credential = auth.get(self._provider) if isinstance(auth, dict) else None
        if not isinstance(credential, dict):
            raise RuntimeError(
                f"Spectra credential unavailable for provider '{self._provider}'."
            )
        if credential.get("type") == "oauth":
            expires = credential.get("expires")
            if not isinstance(expires, (int, float)) or expires <= time.time() * 1000:
                raise RuntimeError(
                    f"Spectra OAuth credential expired for provider '{self._provider}'."
                )

        secrets = collect_secret_values(credential)
        if not secrets:
            raise RuntimeError(
                f"Spectra credential unavailable for provider '{self._provider}'."
            )
        self._known_secrets = secrets
        return {self._provider: credential}, secrets

    async def install(self, environment: BaseEnvironment) -> None:
        await environment.exec(
            command=f"mkdir -p /installed-agent {shlex.quote(REMOTE_HOME)}",
            user="root",
        )
        if self._binary_path.is_file():
            await environment.upload_file(self._binary_path, REMOTE_BINARY)
            await environment.exec(
                command=f"chmod 755 {shlex.quote(REMOTE_BINARY)}",
                user="root",
            )
        else:
            check = await environment.exec(
                command=f"test -x {shlex.quote(REMOTE_BINARY)}",
                user="root",
            )
            if check.return_code != 0:
                raise RuntimeError(
                    "Spectra Linux benchmark binary is missing. Build it with "
                    "'bun run --cwd benchmarks build:linux' or set SPECTRA_BENCH_BINARY."
                )
        if self._branchcut_path.is_file():
            await environment.upload_file(self._branchcut_path, REMOTE_BRANCHCUT)
            await environment.exec(
                command=f"chmod 755 {shlex.quote(REMOTE_BRANCHCUT)}",
                user="root",
            )
        else:
            check = await environment.exec(
                command=f"test -x {shlex.quote(REMOTE_BRANCHCUT)}",
                user="root",
            )
            if check.return_code != 0:
                raise RuntimeError(
                    "Branchcut Linux search binary is missing. Build it beside the "
                    "Spectra benchmark binary, set SPECTRA_BENCH_BRANCHCUT_BINARY, "
                    "or pass branchcut_binary."
                )

        ca_check = await environment.exec(
            command="test -s /etc/ssl/certs/ca-certificates.crt",
            user="root",
        )
        if ca_check.return_code != 0:
            await self.ensure_system_dependencies(environment, ("ca_certificates",))

    async def configure(self, environment: BaseEnvironment) -> None:
        selected, _ = self._load_selected_credential()
        owner = str(environment.default_user) if environment.default_user is not None else "root"
        await environment.exec(
            command=(
                f"mkdir -p {shlex.quote(REMOTE_HOME)} && "
                f"chmod 700 {shlex.quote(REMOTE_HOME)}"
            ),
            user="root",
        )
        with tempfile.TemporaryDirectory(prefix="spectra-auth-") as temp_dir:
            auth_path = Path(temp_dir) / "auth.json"
            auth_path.write_text(json.dumps(selected), encoding="utf-8")
            os.chmod(auth_path, 0o600)
            await environment.upload_file(auth_path, REMOTE_AUTH)
        await environment.exec(
            command=(
                f"chmod 600 {shlex.quote(REMOTE_AUTH)} && "
                f"chown {shlex.quote(owner)} {shlex.quote(REMOTE_AUTH)} && "
                f"chown {shlex.quote(owner)} {shlex.quote(REMOTE_HOME)}"
            ),
            user="root",
        )

    async def _write_log(self, environment: BaseEnvironment, name: str, content: str) -> None:
        host_path = self.logs_dir / name
        host_path.parent.mkdir(parents=True, exist_ok=True)
        host_path.write_text(content, encoding="utf-8")
        remote_path = f"/logs/agent/{name}"
        if environment.is_path_mounted(remote_path, host_path):
            return
        with tempfile.TemporaryDirectory(prefix="spectra-log-") as temp_dir:
            temp_path = Path(temp_dir) / name
            temp_path.write_text(content, encoding="utf-8")
            await environment.upload_file(temp_path, remote_path)

    def _build_trajectory(
        self,
        parsed: dict[str, Any],
        status: str,
        exit_code: int,
        elapsed_ms: int,
        failure_hint: str | None,
        workspace: str,
    ) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "format": "spectra-benchmark-trajectory-v1",
            "agent": {
                "name": self.name(),
                "version": self.version(),
                "provider": self._provider,
                "model": self._model_id,
                "reasoningEffort": self._reasoning_effort,
                "workspace": workspace,
            },
            "status": status,
            "exitCode": exit_code,
            "elapsedMs": elapsed_ms,
            "failureHint": failure_hint,
            "metrics": parsed["metrics"],
            "turns": parsed["turns"],
            "calls": parsed["calls"],
            "eventCount": parsed["eventCount"],
            "terminal": parsed["terminal"],
            "events": parsed["records"],
        }

    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        self._load_selected_credential()
        remote_instruction = REMOTE_INSTRUCTION
        with tempfile.TemporaryDirectory(prefix="spectra-instruction-") as temp_dir:
            instruction_path = Path(temp_dir) / "instruction.txt"
            instruction_path.write_text(instruction, encoding="utf-8")
            await environment.upload_file(instruction_path, remote_instruction)
        await environment.exec(
            command=f"chmod 644 {shlex.quote(remote_instruction)}",
            user="root",
        )

        cwd_result = await environment.exec(command="pwd")
        workspace = (cwd_result.stdout or "").strip().splitlines()
        workspace = workspace[-1].strip() if workspace else "/app"

        args = [
            REMOTE_BINARY,
            "run",
            "--workspace",
            workspace,
            "--agent",
            self._agent_name,
            "--model",
            self._model_reference,
            "--reasoning-effort",
            self._reasoning_effort,
            "--max-turns",
            str(self._max_turns),
            "--max-time-ms",
            str(self._max_time_ms),
            "--jsonl",
        ]
        if self._max_cost_usd is not None:
            args.extend(["--max-cost", f"{self._max_cost_usd:.6f}"])
        command = f"{shlex.join(args)} < {shlex.quote(remote_instruction)}"
        outer_timeout_sec = max(1, math.ceil(self._max_time_ms / 1000) + 20)
        spectra_config: dict[str, Any] = {
            "tools": {
                "approvalMode": self._approval_mode,
                "lsp": {"enabled": False},
            },
        }
        if self._approval_mode == "yolo":
            spectra_config["permission"] = {"external_directory": {"*": "allow"}}

        started = time.monotonic()
        outer_timed_out = False
        try:
            try:
                result = await environment.exec(
                    command=command,
                    env={
                        "SPECTRA_HOME": REMOTE_HOME,
                        "NO_COLOR": "1",
                        "SPECTRA_CONFIG": json.dumps(
                            spectra_config,
                            separators=(",", ":"),
                        ),
                    },
                    timeout_sec=outer_timeout_sec,
                )
                raw_stdout = result.stdout or ""
                raw_stderr = result.stderr or ""
                exit_code = int(result.return_code)
            except asyncio.TimeoutError:
                outer_timed_out = True
                raw_stdout = ""
                raw_stderr = "Spectra run exceeded the outer execution timeout."
                exit_code = 124
        except Exception as exc:
            raise RuntimeError(self._safe_error(exc)) from None
        finally:
            await environment.exec(
                command=f"rm -f {shlex.quote(REMOTE_AUTH)} {shlex.quote(remote_instruction)}",
                user="root",
            )

        elapsed_ms = int((time.monotonic() - started) * 1000)
        sanitized_stderr = redact_text(raw_stderr, self._known_secrets)
        parsed = parse_spectra_output(raw_stdout, self._known_secrets)
        terminal = parsed["terminal"] or {}
        terminal_status = terminal.get("status") if isinstance(terminal.get("status"), str) else None
        if terminal_status:
            status = terminal_status
        elif outer_timed_out or exit_code == 130:
            status = "interrupted"
        elif exit_code == 0:
            status = "completed"
        else:
            status = "error"

        failure_hint: str | None = None
        if outer_timed_out:
            failure_hint = "timeout"
        elif status == "budget_exhausted":
            failure_hint = "budget_exhausted"
        elif status == "denied":
            failure_hint = "policy_denied"
        elif status == "interrupted":
            threshold = max(1, int(self._max_time_ms * 0.9))
            failure_hint = "timeout" if elapsed_ms >= threshold else "cancelled"
        elif exit_code in (124, 137) and elapsed_ms >= max(1, int(self._max_time_ms * 0.9)):
            failure_hint = "timeout"

        terminal_error = terminal.get("error")
        if terminal_error is not None:
            terminal_error = redact_value(terminal_error, self._known_secrets)
        agent_error = terminal_error if isinstance(terminal_error, str) else None
        if agent_error is None and sanitized_stderr.strip():
            agent_error = sanitized_stderr.strip()[-2000:]

        metrics = parsed["metrics"]
        trajectory = self._build_trajectory(
            parsed, status, exit_code, elapsed_ms, failure_hint, workspace
        )
        execution = {
            "schemaVersion": 1,
            "status": status,
            "exitCode": exit_code,
            "elapsedMs": elapsed_ms,
            "failureHint": failure_hint,
            "turns": parsed["turns"],
            "calls": parsed["calls"],
            "metrics": metrics,
            "promptTokens": parsed["promptTokens"],
            "model": self._model_id,
            "provider": self._provider,
            "workspace": workspace,
            "parseErrors": parsed["parseErrors"],
        }

        await self._write_log(environment, "spectra.jsonl", parsed["sanitizedText"])
        await self._write_log(environment, "spectra-stderr.log", sanitized_stderr)
        await self._write_log(
            environment,
            "spectra-trajectory.json",
            f"{json.dumps(redact_value(trajectory, self._known_secrets), indent=2)}\n",
        )
        await self._write_log(
            environment,
            "spectra-execution.json",
            f"{json.dumps(redact_value(execution, self._known_secrets), indent=2)}\n",
        )

        cache_tokens = int(metrics["cacheReadTokens"] + metrics["cacheWriteTokens"])
        context.n_input_tokens = int(parsed["promptTokens"])
        context.n_cache_tokens = cache_tokens
        context.n_output_tokens = int(metrics["outputTokens"])
        context.cost_usd = metrics["costUsd"]
        context.model_usage = {
            self._model_reference: ModelUsage(
                n_input_tokens=context.n_input_tokens,
                n_cache_tokens=context.n_cache_tokens,
                n_output_tokens=context.n_output_tokens,
                cost_usd=context.cost_usd,
            )
        }
        context.metadata = {
            "spectra": {
                "status": status,
                "exitCode": exit_code,
                "elapsedMs": elapsed_ms,
                "failureHint": failure_hint,
                "turns": parsed["turns"],
                "calls": parsed["calls"],
                "metrics": metrics,
                "agentError": agent_error,
                "workspace": workspace,
                "logs": [
                    "spectra.jsonl",
                    "spectra-stderr.log",
                    "spectra-trajectory.json",
                    "spectra-execution.json",
                ],
            }
        }
