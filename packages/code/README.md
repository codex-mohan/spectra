# Spectra Code

> AI coding agent in your terminal. Built on the Spectra core packages and OpenTUI.

Spectra Code is a terminal-native OpenTUI coding agent with CLI utilities, MCP tool-server support, ACP editor integration, custom tools, evolving skills, local file attachments, todo planning, memory tools, provider usage reporting, and configurable safety controls. It runs locally, keeps API keys in the system auth store, and adapts to your project through config files, `AGENTS.md`, skills, memory, and custom tools. It does not use the archived `@mohanscodex/spectra-tui` package.

## Features

- **First-run onboarding** — Versioned setup wizard for provider connection, model selection, approval mode, and Unicode/Nerd symbol choice; re-run with `/onboarding` or `spectra onboarding`.
- **Full-screen TUI** — Chat with agents, switch models/providers, manage sessions, view costs, inspect usage, and control permissions.
- **Agent modes and subagents** — `build`, `plan`, and `debug` modes with tailored tool access; `explore` is available as a fast read-only sub-agent, and task delegation can run in foreground or background sessions.
- **File attachments** — Use `@` fuzzy file autocomplete to attach local files with MIME detection, path metadata, visual badges, and provider serialization.
- **Todo planning** — `/todo` slash commands plus a built-in todo tool render phased task plans inline.
- **Bundled and evolving skills** — 60+ bundled skills plus skills learned from sessions and custom user/project skills.
- **Memory tools** — Project, user, and session memory surfaces with scoped theming and safe tool rendering.
- **Custom tools** — Add `.ts` or `.js` tools in `.spectra/tools/`, `.opencode/tools/`, `.claude/tools/`, `.agents/tools/`, or the global Spectra config directory.
- **MCP integration** — Connect stdio and HTTP MCP servers and expose their tools to the agent.
- **ACP support** — Run as an Agent Client Protocol server for editors such as Zed, Neovim, JetBrains, and other ACP-compatible clients.
- **Provider management** — Built-in cloud providers, OAuth/device-login coding plans, local runtimes such as Ollama and LM Studio, and custom OpenAI-compatible providers.
- **Security controls** — Permission rules, path safety, read-before-write guards, SSRF protection, and doom-loop detection.
- **Cost and token visibility** — Real-time cost display, token counts, model pricing, and provider usage windows.

## Install

Install the CLI globally:

```bash
bun add -g @mohanscodex/spectra-code
```

Or run once without installing:

```bash
npx @mohanscodex/spectra-code
# or
bunx @mohanscodex/spectra-code
```

Set an API key before running Spectra Code:

```bash
export ANTHROPIC_API_KEY="..."
# or
export SPECTRA_API_KEY="..."
```

Supported key sources include `SPECTRA_API_KEY`, `ANTHROPIC_API_KEY`, and `OPENAI_API_KEY`.

## Quick start

```bash
spectra
```

This launches the TUI in the current directory.

Useful first commands:

```bash
spectra doctor          # Check config, API key, shell, git, ripgrep, fd, and provider setup
spectra session list    # List saved sessions for the current project
spectra agent list      # List available agent modes
spectra mcp list        # List configured MCP servers
spectra acp             # Start the ACP server on stdio
```

## Usage

### TUI

Run the default command:

```bash
spectra
```

The TUI lets you:

- Chat with the selected agent.
- Switch between `build`, `plan`, and `debug` modes.
- Launch foreground/background subagents and navigate child sessions.
- Attach local files from the prompt with `@` autocomplete.
- Switch models and providers, including local runtimes and OAuth-backed coding-plan providers.
- Browse, resume, fork, archive, rename, and delete sessions.
- Manage permissions, memory, skills, usage, and security settings.
- View token usage, cost, shell timing, tool calls, syntax-highlighted output, and model thinking output.
- Use slash commands such as `/sessions`, `/agent`, `/todo`, `/thinking`, `/tools`, `/permissions`, `/memory`, `/usage`, `/theme`, `/stats`, and `/doctor`.

### CLI

```bash
spectra session list
spectra session delete --id <id>
spectra agent list
spectra doctor
spectra db path
```

`session delete` can also be run without `--id` to select a session interactively.

### Attachments and todos

Use `@` in the prompt to fuzzy-search project files, attach one, and send it as typed file content to providers that support multimodal or file inputs. Attachments keep filename, path, MIME, and size metadata so providers and transcripts can preserve context.

Use `/todo` to edit, import, export, copy, append, start, complete, or drop phased todos. Agent todo tool results render inline with phase hierarchy and validation feedback.

### MCP

List configured servers:

```bash
spectra mcp list
```

Add a local stdio MCP server:

```bash
spectra mcp add filesystem --command "npx -y @modelcontextprotocol/server-filesystem ."
spectra mcp connect filesystem
spectra mcp tools --server filesystem
spectra mcp disconnect filesystem
```

Add a remote HTTP MCP server:

```bash
spectra mcp add my-api --url "https://example.com/mcp" --header "Authorization=Bearer ..."
spectra mcp connect my-api
```

Remove a server:

```bash
spectra mcp remove filesystem
```

MCP servers are stored in the Spectra config file as `mcp` entries.

### ACP

Run Spectra Code as an ACP-compatible agent:

```bash
spectra acp
```

Compatible with any editor that supports the [Agent Client Protocol](https://agentclientprotocol.com).

#### Zed

Add this to `~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "Spectra Code": {
      "command": "spectra",
      "args": ["acp"]
    }
  }
}
```

#### Neovim (avante.nvim)

```lua
{
  acp_providers = {
    ["spectra"] = {
      command = "spectra",
      args = { "acp" }
    }
  }
}
```

## Configuration

Spectra Code reads configuration from environment variables and JSON files.

Configuration files are discovered in this order, with closer project-level config taking precedence:

1. `SPECTRA_CONFIG` environment variable, parsed as JSON.
2. `spectra.json`, `spectra.jsonc`, `config.json`, `opencode.json`, or `opencode.jsonc` in discovered config directories.
3. Global config directory:
   - Linux/macOS: `~/.config/spectra/`
   - Windows: `%APPDATA%\spectra\`

Discovered project/user directories include `.spectra`, `.opencode`, `.claude`, and `.agents` found while walking from the current directory up to your home directory, plus `~/.spectra`.

Example `spectra.json`:

```json
{
  "model": "anthropic/claude-sonnet-4-20250514",
  "provider": "anthropic",
  "smallModel": "anthropic/claude-3-5-haiku-20241022",
  "agent": "build",
  "theme": "dark",
  "mcp": [
    {
      "name": "filesystem",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "enabled": true
    }
  ],
  "providers": {
    "local-llm": {
      "name": "Local LLM",
      "baseUrl": "http://localhost:11434/v1",
      "models": {
        "local-model": {
          "name": "local-model",
          "contextWindow": 128000,
          "maxOutput": 32000
        }
      }
    }
  },
  "permission": {
    "read": { "*": "ask" },
    "write": { "*.env": "deny" },
    "bash": { "git *": "allow", "rm *": "deny", "*": "ask" },
    "external_directory": { "*": "ask", "~/Downloads/*": "allow" }
  },
  "security": {
    "writeGuard": "soft",
    "blockedPaths": ["**/.ssh/**", "**/.aws/credentials"],
    "allowedPaths": [".env.example"],
    "ssrf": {
      "blockPrivate": true,
      "allowedHosts": ["api.internal.corp"]
    }
  }
}
```

Useful environment variables:

- `SPECTRA_CONFIG` — JSON config object.
- `SPECTRA_MODEL` — default model.
- `SPECTRA_PROVIDER` — default provider.
- `SPECTRA_API_KEY` — API key override.
- `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` — provider-specific keys.

## Unified resources

The `read` tool accepts ordinary paths, HTTP(S) URLs, and internal resource URIs through the same interface. Internal protocols keep large or specialized context outside the permanent prompt and load it only when needed.

| Protocol | Resource |
|---|---|
| `skills://` | All available skills with short descriptions. Add `?q=topic` for ranked matches. |
| `skill://<name>[/path]` | Bundled, evolving, user, or project skill files |
| `rule://<name>` | Active project instruction sources |
| `agent://<id>[/field]` | Background task or child-session output, with JSON field extraction |
| `artifact://<id>` | Recoverable large tool output |
| `history://<session-id>[/field]` | Persisted session state and messages |
| `memory://project`, `memory://user`, `memory://memory` | Scoped memory files |
| `local://<path>` | Session-local mutable files |
| `mcp://<resource-uri>` | Resources advertised by connected MCP servers |
| `issue://<number>`, `pr://<number>` | GitHub issue or pull request for the current repository |
| `ssh://<host>/<path>` | Files or shallow directory listings on configured SSH hosts |
| `vault://<path>` | Read-only files under `SPECTRA_VAULT_DIR` |
| `spectra://readme`, `spectra://agents`, `spectra://docs/<path>` | Spectra documentation |

Append `:N`, `:N-M`, comma-separated ranges, `:raw`, or `:conflicts` to file and resource paths. Unselected results larger than the inline limit are saved under `.spectra/artifacts/` and returned as an `artifact://<id>` reference.

Programmatic consumers can register additional schemes with `InternalUrlRouter` or create a session-aware tool with `createReadTool()`.

## Custom tools

Create a `tools` directory in any discovered config directory, such as `.spectra/tools/`, then add `.ts` or `.js` files.

Each default export becomes a tool named after the file. Named exports become `<file>_<export>` tools.

```typescript
// .spectra/tools/weather.ts
import { z } from "zod";

export default {
  description: "Get current weather for a location",
  args: {
    location: z.string().describe("City name"),
  },
  async execute(args: { location: string }) {
    const res = await fetch(
      `https://api.weather.com/current?city=${encodeURIComponent(args.location)}`
    );
    const data = await res.json();
    return `Weather in ${args.location}: ${data.temp}°C, ${data.condition}`;
  },
};
```

Multiple tools per file:

```typescript
// .spectra/tools/math.ts
import { z } from "zod";

export const add = {
  description: "Add two numbers",
  args: { a: z.number(), b: z.number() },
  async execute(args: { a: number; b: number }) {
    return String(args.a + args.b);
  },
};

export const multiply = {
  description: "Multiply two numbers",
  args: { a: z.number(), b: z.number() },
  async execute(args: { a: number; b: number }) {
    return String(args.a * args.b);
  },
};
```

This creates `math_add` and `math_multiply`.

Custom tools can return a string or an MCP-style result:

```typescript
return {
  content: [{ type: "text", text: "Done" }],
};
```

## Skills

Skills are reusable workflows that Spectra Code can discover and load during a session.

Skill layers, from lowest to highest precedence:

| Layer | Location | Notes |
| --- | --- | --- |
| Bundled | Included in the npm package | Shipped with 60+ workflows |
| Evolving | `~/.spectra/skills/` | Explicitly proposed during work and saved after user review |
| User/project | `.claude/skills/`, `.agents/skills/`, `~/.claude/skills/`, and other discovered skill directories | Override bundled and evolving skills |

Create a custom skill with a `SKILL.md` file:

```markdown
---
name: my-deploy
description: Deploy to my custom platform
when_to_use: when the user asks to deploy to our platform
---

# My Deploy

## Steps
1. Run tests.
2. Build the project.
3. Deploy with the custom platform CLI.
```

During a session, the agent uses `read` with `skills://` to discover skills and `skill://<name>` to load instructions. A completed, reusable workflow may be submitted through `propose_skill`; proposals remain pending until you approve or reject them with `/skills`. Ordinary tasks no longer launch automatic skill synthesis.

## Security

Spectra Code uses layered safety controls that are configurable but not hardcoded.

### Permissions

Permission rules use `allow`, `ask`, or `deny`.

```json
{
  "permission": {
    "*": "ask",
    "read": { "*": "ask" },
    "write": { "*.env": "deny" },
    "bash": { "git *": "allow", "rm *": "deny", "*": "ask" },
    "external_directory": { "*": "ask", "~/Downloads/*": "allow" }
  }
}
```

Supported permission keys include:

- `read`
- `write`
- `bash`
- `grep`
- `glob`
- `web_fetch`
- `task`
- `external_directory`

### Read-before-write guard

Write-capable tools can require files to be read before they are overwritten.

```json
{
  "security": {
    "writeGuard": "soft",
    "writeGuardExclude": ["apply_patch"]
  }
}
```

Modes:

| Mode | Behavior |
| --- | --- |
| `soft` | First untracked write to an unread file is refused; a second attempt is allowed. |
| `strict` | Writes are blocked until the file has been read. |
| `off` | Disabled. |

### Path safety

Block sensitive paths by default and allow specific exceptions:

```json
{
  "security": {
    "blockedPaths": ["**/.ssh/**", "**/.aws/credentials", "**/.gnupg/**"],
    "allowedPaths": [".env.example"]
  }
}
```

### SSRF guard

HTTP(S) reads use the `web_fetch` network permission and can block loopback and private-network addresses.

```json
{
  "security": {
    "ssrf": {
      "blockPrivate": true,
      "blockLoopback": true,
      "allowedHosts": ["api.internal.corp"],
      "followRedirects": false
    }
  }
}
```

### Doom-loop detection

Spectra Code detects repeated or unproductive tool loops and can warn or stop the agent when it sees patterns such as repeated identical calls, long read-only loops, or repeated patch failures.

## Sessions and checkpoints

Sessions are stored in the global data directory:

- Linux: `~/.local/share/spectra/sessions/sessions.db`
- macOS: `~/Library/Application Support/spectra/sessions/sessions.db`
- Windows: `%LOCALAPPDATA%\spectra\sessions\sessions.db`

File snapshots are stored separately under the global data directory and are used for checkpoints and rollback.

## Architecture

```text
src/cli.ts                         CLI entry point
src/tui/                           Full-screen TUI with React and @opentui
src/agents/                        Agent definitions and tool filtering
src/commands/                      CLI command implementations
src/integrations/                  MCP client, ACP server, custom tool loader
src/services/                      Config, sessions, auth store, context, snapshots
src/tools/                         Built-in tools and tool composition
src/security/                      Permissions, path safety, read tracking, SSRF, doom-loop detection
src/utils/                         Platform and filesystem helpers
skills/                            Bundled skill library
```

## API

Use the package programmatically:

```typescript
import {
  launchTui,
  loadConfig,
  loadContext,
  SessionStore,
  builtinTools,
  shellTool,
  createReadTool,
  readTool,
  InternalUrlRouter,
  createInternalUrlRouter,
  writeTool,
  getGlobalDataDir,
} from "@mohanscodex/spectra-code";

const config = loadConfig();
const store = new SessionStore();
const sessions = store.list(process.cwd());
```

Exported helpers include:

- `launchTui`
- `loadConfig`
- `loadContext`
- `SessionStore`
- MCP helpers such as `connectServer`, `disconnectServer`, `listConnectedServers`, `listServerTools`, and `readServerResource`
- MCP authoring helpers such as `MCP_PRESETS`, `parseMcpServersJson`, `splitArguments`, and `formatArguments`
- Resource helpers such as `createReadTool`, `InternalUrlRouter`, `createInternalUrlRouter`, and `ArtifactStore`
- Tool helpers such as `builtinTools`, `createAllTools`, `createAllToolsWithMcp`, and `createAllToolsWithExtensions`
- Built-in tools such as `shellTool`, `readTool`, `writeTool`, `editTool`, `grepTool`, `globTool`, `webFetchTool`, and `proposeSkillTool`
- Platform helpers such as `getPlatformInfo`, `getSystemPrompt`, `getGlobalConfigDir`, `getGlobalDataDir`, and `getGlobalCacheDir`

## Development

```bash
bun install
bun run build
bun run dev
bun run lint
bun test
```

Package scripts:

| Script | Command |
| --- | --- |
| `build` | `tsc` |
| `dev` | `bun src/cli.ts` |
| `start` | `bun src/cli.ts` |
| `spectra:help` | `tsx src/cli.ts --help` |
| `test` | `vitest --run` |
| `lint` | `tsc --noEmit` |

## Troubleshooting

### No API key found

Run `spectra doctor` and set one of:

```bash
export SPECTRA_API_KEY="..."
export ANTHROPIC_API_KEY="..."
export OPENAI_API_KEY="..."
```

### MCP server fails to connect

Check the command or URL in `spectra mcp list`, then try:

```bash
spectra mcp connect <server-name>
spectra mcp tools --server <server-name>
```

Make sure the MCP server command is available on `PATH`.

### Slow file search

Install `ripgrep` and `fd` for faster `grep` and `glob` fallbacks:

```bash
# macOS
brew install ripgrep fd

# Windows
winget install BurntSushi.ripgrep.MSVC
winget install sharkdp.fd
```

### Custom tool does not load

Place the file in a discovered `tools` directory, for example `.spectra/tools/`, and export either a default tool or named tools. Load errors are printed to the console.

## License

MIT
