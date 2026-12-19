import type { SpectraTool } from './types.js';
import { createShellTool } from './shell.js';
import { createReadTool } from './read.js';
import { createWriteTool } from './write.js';
import { createEditTool } from './edit.js';
import { createGrepTool } from './grep.js';
import { createGlobTool } from './glob.js';
import { createWebFetchTool } from './web-fetch.js';
import { createWebSearchTool } from './web-search/index.js';
import { createLspTool, LSP_WRITE_ACTIONS } from './lsp.js';
import { createJobTool, createIrcTool } from './job.js';
import { createBrowserTools } from './browser.js';
import { pluginHost, workspacePluginHost } from '../plugins/host.js';
import { applyLspAfterWrite } from '../lsp/post-write.js';
import { jobRegistry } from '../services/job-registry.js';
import { autoBackground } from '../services/auto-background.js';
import { loadConfig } from '../services/config.js';
import { createMemoryTool } from './memory.js';
import { proposeSkillTool } from './propose-skill.js';
import { createTaskTool } from './task.js';
import { createTodoTool } from './todo.js';
import { createAskTool, type AskHandler } from './ask.js';
import type { AgentTool, ToolResult } from '@mohanscodex/spectra-agent';
import { defineTool, createSkillTool, createFindSkillsTool, uniqueTools, withToolPolicy } from '@mohanscodex/spectra-agent';
import type { Skill } from '@mohanscodex/spectra-agent';
import { textResult } from './utils.js';
import { listConnectedServers } from '../integrations/mcp/index.js';
import { createMcpAgentTools } from './mcp-tool.js';
import { loadCustomTools } from '../integrations/custom-tools/index.js';
import type { SecurityManager } from '../security/index.js';
import type { ApprovalTier } from '../security/approval.js';
import { createSecurityManager, PermissionDeniedError } from '../security/index.js';
import { filterToolsByAgent } from '../agents/index.js';
import type { AgentRegistryConfig } from '../agents/registry.js';
import { incrementUseCount, getEvolvingSkillId } from '../services/skill-store.js';
import { loadAllSkills } from '../services/skill-catalog.js';
import type { SessionStore } from '../services/session-store.js';
import { dirname, join, resolve } from 'path';
import { guardToolOutput } from '../security/output-guard.js';
import { fileURLToPath } from 'url';

import { ReadSnapshotStore } from './read-snapshots.js';
export { type SpectraTool } from './types.js';

function createBuiltinTools(
	askHandler?: AskHandler,
	readOptions: Parameters<typeof createReadTool>[0] = {},
	editOptions: Parameters<typeof createEditTool>[0] = {},
): SpectraTool<any>[] {
	const snapshots = readOptions.snapshots ?? editOptions.snapshots ?? new ReadSnapshotStore();
	const guard = readOptions.ssrfGuard;
	return [
		createShellTool(readOptions.cwd),
		createReadTool({ ...readOptions, snapshots }),
		createWriteTool(readOptions.cwd),
		createEditTool({ cwd: readOptions.cwd, ...editOptions, snapshots }),
		createGrepTool(readOptions.cwd),
		createGlobTool(readOptions.cwd),
		createWebFetchTool(guard),
		createWebSearchTool(guard, readOptions.cwd),
		createLspTool(readOptions.cwd),
		createMemoryTool(readOptions.cwd),
		proposeSkillTool,
		createAskTool(askHandler),
	];
}

export const builtinTools: SpectraTool<any>[] = createBuiltinTools();
pluginHost.setReservedToolNames(builtinTools.map((tool) => tool.name));

const builtinToolByName = new Map(builtinTools.map((tool) => [tool.name, tool]));

export function getToolStreamingDisplay(toolName: string): SpectraTool['streaming'] {
	return builtinToolByName.get(toolName)?.streaming;
}

const FILE_TOOL_NAMES = new Set(['read', 'write', 'edit', 'grep', 'glob', 'bash', 'shell']);

function approvalTier(toolName: string, action = ''): ApprovalTier {
	switch (toolName) {
		case 'read':
		case 'glob':
		case 'grep':
		case 'ask':
			return 'read';
		case 'memory':
			return ['read', 'list', 'search', 'reflect'].includes(action) ? 'read' : 'write';
		case 'lsp':
			return LSP_WRITE_ACTIONS.has(action) ? 'write' : 'read';
		case 'todo':
			return action === 'view' ? 'read' : 'write';
		case 'job':
			return ['list', 'status', 'probe', 'transcript', 'wait'].includes(action) ? 'read' : 'write';
		case 'irc':
			return action === 'list' ? 'read' : 'write';
		case 'write':
		case 'edit':
		case 'propose_skill':
		case 'task':
			return 'write';
		case 'shell':
		case 'bash':
			return 'exec';
		case 'web_fetch':
		case 'web_search':
			return 'network';
		case 'browser_open':
		case 'browser_observe':
		case 'browser_click':
		case 'browser_type':
		case 'browser_extract':
		case 'browser_wait':
		case 'browser_screenshot':
		case 'browser_close':
			return 'network';
		default:
			return 'exec';
	}
}

function wrapExecute(tool: SpectraTool, security: SecurityManager, cwd: string): SpectraTool['execute'] {
	const tracker = security.getReadTracker();
	const doomLoop = security.getDoomLoop();

	return async (args, ctx) => {
		if (tool.name === 'web_fetch' || tool.name === 'webfetch') {
			const url = typeof args?.url === 'string' ? args.url : undefined;
			try {
				if (url) new URL(url);
			} catch {
				return { content: [{ type: 'text', text: `Invalid URL: ${url}` }], isError: true };
			}
		}

		const loopResult = doomLoop.recordToolCall(tool.name, args);
		if (!loopResult.ok) {
			if (!loadConfig(cwd).security?.doomLoop?.ask) {
				return { content: [{ type: 'text', text: loopResult.message }], isError: true };
			}
			try {
				await security.checkPermission('doom_loop', [tool.name], tool.name, loopResult.message, { safety: 'prompt' });
				doomLoop.clearCall(tool.name, args);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				return { content: [{ type: 'text', text: `${loopResult.message} (${reason})` }], isError: true };
			}
		}

		const patterns = security.extractToolPatterns(tool.name, args);

		const action = typeof args?.action === 'string' ? args.action : typeof args?.op === 'string' ? args.op : '';
		const lspWrite = tool.name === 'lsp' && LSP_WRITE_ACTIONS.has(action);
		const browserTool = tool.name.startsWith('browser_');
		const permission = tool.name === 'lsp'
			? (lspWrite ? 'lsp_write' : 'lsp')
			: browserTool ? 'browser'
			: tool.permission ?? tool.name;
		const tier = approvalTier(tool.name, action);
		const file = typeof args?.file === 'string' ? args.file : undefined;
		const symbol = typeof args?.symbol === 'string' ? args.symbol : undefined;
		const rename = typeof args?.new_name === 'string' ? args.new_name : undefined;
		const detail = tool.name === 'lsp'
			? [`lsp ${action}`, file, symbol ? `(${symbol})` : undefined, rename ? `→ ${rename}` : undefined].filter(Boolean).join(' · ')
			: patterns.toolPatterns[0];

		for (const extPath of patterns.externalPaths) {
			try {
				await security.checkPermission('external_directory', [extPath], tool.name, extPath, { tier: 'write', external: true });
			} catch (err) {
				if (err instanceof PermissionDeniedError) {
					return { content: [{ type: 'text', text: `External file access denied: ${err.message}` }], isError: true, denied: true };
				}
				throw err;
			}
		}

		if (!browserTool) {
			const targets = tool.name === 'lsp'
				? [action || 'lsp']
				: tool.name === 'bash' ? [...patterns.toolPatterns, ...patterns.pathPatterns]
				: patterns.pathPatterns.length > 0 ? patterns.pathPatterns : patterns.toolPatterns;
			try {
				await security.checkPermission(permission, targets, tool.name, detail, { tier });
			} catch (err) {
				if (err instanceof PermissionDeniedError) {
					return { content: [{ type: 'text', text: `Permission denied: ${err.message}` }], isError: true, denied: true };
				}
				throw err;
			}
		}

		const checkedPaths = tool.name === 'bash' && typeof args.workdir === 'string'
			? [...patterns.pathPatterns, resolve(cwd, args.workdir)] : patterns.pathPatterns;
		for (const pathPattern of checkedPaths) {
			try {
				security.checkPath(pathPattern);
			} catch (err) {
				if (err instanceof PermissionDeniedError) {
					return { content: [{ type: 'text', text: `Path safety blocked: ${pathPattern}` }], isError: true, denied: true };
				}
				throw err;
			}
		}

		const caps = tool.capabilities ?? { reads: false, writes: false };
		for (const pathPattern of patterns.pathPatterns) {
			if (caps.writes) {
				const guard = tracker.checkWrite(pathPattern, cwd, tool.name);
				if (!guard.ok) {
					return { content: [{ type: 'text', text: guard.reason }], isError: true };
				}
			}
		}

		if (tool.name === 'web_fetch' || tool.name === 'webfetch') {
			const url = (args as Record<string, unknown>).url as string | undefined;
			if (url) {
				const ssrfResult = security.getSsrfGuard().check(url);
				if (!ssrfResult.ok) {
					return { content: [{ type: 'text', text: `SSRF guard: ${ssrfResult.reason}` }], isError: true, denied: true };
				}
			}
		}

		ctx.signal?.throwIfAborted();
		const backgroundable = (tool.name === 'shell' || tool.name === 'bash')
			&& Boolean(ctx.sessionId)
			&& (loadConfig(cwd).tasks?.autoBackground?.onUserMessage ?? true);

		let result;
		if (backgroundable) {
			const promotion = autoBackground.prepare(ctx.signal);
			const execution = tool.execute(args, ctx);
			const outcome = await Promise.race([
				execution.then((value) => ({ kind: 'done' as const, value })),
				promotion.promise.then(() => ({ kind: 'promote' as const })),
			]);
			promotion.cancel();
			if (outcome.kind === 'promote') {
				const jobId = `tool-${ctx.toolCallId}`;
				jobRegistry.create({
					id: jobId,
					parentSessionId: ctx.sessionId!,
					agent: tool.name,
					description: String(patterns.toolPatterns[0] ?? tool.name).slice(0, 120),
					prompt: JSON.stringify(args),
					state: 'running',
				});
				execution.then((value) => {
					const text = value.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
					jobRegistry.complete(jobId, jobRegistry.get(jobId)?.generation ?? 0, text || (value.isError ? 'Tool failed' : '(no output)'));
				}).catch((error: unknown) => {
					jobRegistry.fail(jobId, jobRegistry.get(jobId)?.generation ?? 0, error instanceof Error ? error.message : String(error));
				});
				return {
					content: [{ type: 'text', text: `Backgrounded as job ${jobId}; result will be delivered automatically.` }],
					details: { jobId, background: true, tool: tool.name },
				};
			}
			result = outcome.value;
		} else {
			result = await tool.execute(args, ctx);
		}

		if (result.isError !== true && (tool.name === 'write' || tool.name === 'edit')) {
			const target = typeof args?.path === 'string' ? args.path : typeof args?.file_path === 'string' ? args.file_path : undefined;
			if (target) {
				try {
					const post = await applyLspAfterWrite(resolve(cwd, target), loadConfig(cwd).tools?.lsp);
					if (post.text) {
						result = {
							...result,
							content: result.content.map((part) => (
								part.type === 'text' ? { ...part, text: `${part.text}${post.text}` } : part
							)),
						};
					}
				} catch {
					// LSP post-processing must never fail a successful write.
				}
			}
		}

		const toolOk = result.isError !== true;
		const loopCheck = doomLoop.recordToolResult(tool.name, toolOk);
		if (!loopCheck.ok && loopCheck.action === 'warn') {
			security.warn(loopCheck.message);
		}
		if (!loopCheck.ok && loopCheck.action === 'stop') {
			return { content: [{ type: 'text', text: loopCheck.message }], isError: true };
		}

		if (tool.name === 'edit' || tool.name === 'patch') {
			if (toolOk) {
				for (const pathPattern of patterns.pathPatterns) {
					doomLoop.recordPatchSuccess(pathPattern);
				}
			} else {
				for (const pathPattern of patterns.pathPatterns) {
					const spiralResult = doomLoop.recordPatchFailure(pathPattern);
					if (!spiralResult.ok && spiralResult.action === 'warn') {
						security.warn(spiralResult.message);
					}
					if (!spiralResult.ok && spiralResult.action === 'stop') {
						return { content: [{ type: 'text', text: spiralResult.message }], isError: true };
					}
				}
			}
		}

		for (const pathPattern of patterns.pathPatterns) {
			if (caps.reads && toolOk) {
				tracker.recordRead(pathPattern, cwd);
			}
			if (caps.writes && toolOk) {
				tracker.recordWrite(pathPattern, cwd);
			}
		}

		return result;
	};
}

function withOutputGuard(tool: AgentTool, cwd = process.cwd()): AgentTool {
	if (tool.name === 'read' || tool.name === 'grep' || tool.name === 'glob') return tool;
	const execute = tool.execute;
	return {
		...tool,
		execute: async (toolCallId, args, signal, onUpdate, context) => {
			const result = await execute(toolCallId, args, signal, onUpdate, context);
			const bloat = loadConfig(cwd).safety?.outputBloat;
			if (bloat?.truncateBytes === 0) return result;
			return (await guardToolOutput(tool.name, result, {
				truncateBytes: bloat?.truncateBytes ?? 200_000,
				artifactDir: join(cwd, '.spectra', 'artifacts'),
			})).result;
		},
	};
}

export function spectraToolToAgentTool(specTool: SpectraTool, security?: SecurityManager, cwd = process.cwd()): AgentTool {
	const execute = security ? wrapExecute(specTool, security, cwd) : specTool.execute;

	return defineTool({
		name: specTool.name,
		label: typeof specTool.displayName === 'string' ? specTool.displayName : undefined,
		description: specTool.description,
		parameters: specTool.parameters,
		promptGuidelines: specTool.promptGuidelines,
		execute: async (args, ctx) => {
			ctx.signal?.throwIfAborted();
			const before = await workspacePluginHost(cwd).runToolBefore({ toolName: specTool.name, args: args as Record<string, unknown>, sessionId: ctx.sessionId });
			if (before.block) {
				return { content: [{ type: 'text', text: before.reason ?? `Blocked by plugin hook: ${specTool.name}` }], isError: true };
			}
			ctx.signal?.throwIfAborted();
			let result = await execute(args, ctx);
			const after = await workspacePluginHost(cwd).runToolAfter({
				toolName: specTool.name,
				args: args as Record<string, unknown>,
				sessionId: ctx.sessionId,
				result: { content: result.content as unknown as Array<{ type: string; [key: string]: unknown }>, isError: result.isError },
			});
			if (after) result = { ...result, content: after.content as unknown as typeof result.content, isError: after.isError ?? result.isError };
			const bloat = loadConfig(cwd).safety?.outputBloat;
			if (bloat?.truncateBytes !== 0) {
				result = (await guardToolOutput(specTool.name, result, {
					truncateBytes: bloat?.truncateBytes ?? 200_000,
					artifactDir: join(cwd, '.spectra', 'artifacts'),
				})).result;
			}
			return result;
		},
	});
}

export function createAllTools(): SpectraTool[] {
	return [...builtinTools, ...createBrowserTools(), ...pluginHost.tools()];
}

export async function createAllToolsWithMcp(): Promise<{
	builtin: AgentTool[];
	mcp: AgentTool[];
	all: AgentTool[];
}> {
	const builtin = builtinTools.map((t) => spectraToolToAgentTool(t));

	const connected = listConnectedServers();
	const mcp: AgentTool[] = [];
	for (const server of connected) {
		if (server.tools.length > 0) {
			mcp.push(...createMcpAgentTools(server.name, server.tools));
		}
	}

	const guardedMcp = mcp.map(tool => withOutputGuard(tool));
	return {
		builtin,
		mcp: guardedMcp,
		all: [...builtin, ...guardedMcp],
	};
}

export function getToolStats(): { builtin: number; mcp: number; total: number } {
	const connected = listConnectedServers();
	const mcpCount = connected.reduce((sum, s) => sum + s.tools.length, 0);
	const browserCount = createBrowserTools().length;
	return {
		builtin: builtinTools.length + browserCount,
		mcp: mcpCount,
		total: builtinTools.length + browserCount + mcpCount,
	};
}

export async function createAllToolsWithExtensions(options: { includeSkillProposal?: boolean; cwd?: string; security?: SecurityManager } = {}): Promise<{
	builtin: AgentTool[];
	mcp: AgentTool[];
	custom: AgentTool[];
	all: AgentTool[];
}> {
	const cwd = options.cwd ?? process.cwd();
	const security = options.security ?? createWorkspaceSecurity(cwd);
	await initializeWorkspaceTools(cwd);
	const builtin = [
		...createBuiltinTools(undefined, { cwd, ssrfGuard: security.getSsrfGuard() })
			.filter((tool) => options.includeSkillProposal !== false || tool.name !== 'propose_skill')
			.map((tool) => spectraToolToAgentTool(tool, security, cwd)),
		...createBrowserTools({ security }).map((tool) => spectraToolToAgentTool(tool, security, cwd)),
		...workspacePluginHost(cwd).tools().map((tool) => spectraToolToAgentTool(tool, security, cwd)),
	];

	const guardedMcp = createGatedMcpTools(security, cwd);
	const guardedCustom = (await loadCustomTools(cwd)).map(tool => gateExtension(tool, security, cwd, 'custom'));
	return {
		builtin,
		mcp: guardedMcp,
		custom: guardedCustom,
		all: uniqueTools([...builtin, ...guardedMcp, ...guardedCustom]),
	};
}

export async function initializeWorkspaceTools(cwd: string) {
	const host = workspacePluginHost(cwd);
	host.setReservedToolNames([...builtinTools.map(t => t.name), 'skill', 'find_skills', 'todo', 'task', 'job', 'irc', ...createBrowserTools().map(t => t.name)]);
	await host.initialize(cwd);
}

export function createWorkspaceSecurity(cwd: string) {
	const source = () => {
		const cfg = loadConfig(cwd);
		return { permission: cfg.permission, permissions: cfg.permissions, approvalMode: cfg.tools?.approvalMode ?? 'write' as const, approval: cfg.tools?.approval };
	};
	return createSecurityManager({ cwd, source, security: loadConfig(cwd).security });
}

function gateExtension(tool: AgentTool, security: SecurityManager, cwd: string, kind: 'mcp' | 'custom'): AgentTool {
	return withOutputGuard(withToolPolicy(tool, {
		approve: async () => {
			try {
				await security.checkPermission(kind, [tool.name], tool.name, kind + ' tool ' + tool.name, { tier: 'exec' });
				return true;
			} catch (err) {
				if (!(err instanceof PermissionDeniedError)) throw err;
				return err.message;
			}
		},
	}), cwd);
}

function createGatedMcpTools(security: SecurityManager, cwd: string): AgentTool[] {
	return listConnectedServers().flatMap(server => createMcpAgentTools(server.name, server.tools)
		.map(tool => gateExtension(tool, security, cwd, 'mcp')));
}

export function createAllToolsWithSecurity(
	security: SecurityManager,
	config?: AgentRegistryConfig,
	sessionStore?: SessionStore,
	parentSessionId?: string,
	askHandler?: AskHandler,
	cwd = process.cwd(),
): AgentTool[] {
	const snapshots = new ReadSnapshotStore();
	const tools = [...createBuiltinTools(askHandler, {
		cwd,
		sessionStore,
		sessionId: parentSessionId,
		ssrfGuard: security.getSsrfGuard(),
		snapshots,
	}, { snapshots }), createTodoTool(sessionStore, parentSessionId)].map((t) => spectraToolToAgentTool(t, security, cwd));
	if (config) {
		tools.push(spectraToolToAgentTool(createTaskTool({ ...config, cwd }, security, sessionStore, parentSessionId), security, cwd));
	}
	tools.push(spectraToolToAgentTool(createJobTool(sessionStore, parentSessionId), security, cwd));
	tools.push(spectraToolToAgentTool(createIrcTool(parentSessionId), security, cwd));
	tools.push(...createBrowserTools({ security }).map((tool) => spectraToolToAgentTool(tool, security, cwd)));
	tools.push(...workspacePluginHost(cwd).tools().map((tool) => spectraToolToAgentTool(tool, security, cwd)));
	tools.push(...createGatedMcpTools(security, cwd));
	return uniqueTools(tools);
}

export async function discoverAndCreateSkillTools(cwd = process.cwd()): Promise<{
	skills: Map<string, Skill>;
	tools: AgentTool[];
}> {
	const skills = await loadAllSkills(cwd);

	const tools: AgentTool[] = [];
	if (skills.size > 0) {
		const skillTool = createSkillTool(skills);
		const executeSkill = skillTool.execute;
		skillTool.execute = async (toolCallId, args) => {
			const result = await executeSkill(toolCallId, args);
			if (!result.isError && typeof args.name === 'string') {
				const usedSkill = skills.get(args.name);
				if (usedSkill) {
					const evolvingSkillId = getEvolvingSkillId(usedSkill);
					if (evolvingSkillId) incrementUseCount(evolvingSkillId).catch(() => {});
				}
			}
			return result;
		};
		tools.push(createFindSkillsTool(skills), skillTool);
	}
	return { skills, tools };
}

export function getToolDisplayName(tool: SpectraTool, args: unknown, result?: ToolResult): string {
	if (!tool.displayName) return tool.name;
	if (typeof tool.displayName === 'string') return tool.displayName;
	return tool.displayName(args, result as ToolResult);
}


/** Discover the same workspace tools for every host. Interactive tools require a UI callback. */
export async function assembleWorkspaceTools(
	security: SecurityManager, registry: AgentRegistryConfig & { cwd: string }, agentName: string,
	store?: SessionStore, sessionId?: string, ask?: AskHandler,
): Promise<AgentTool[]> {
	const { cwd, catalog } = registry;
	await initializeWorkspaceTools(cwd);
	const builtin = createAllToolsWithSecurity(security, registry, store, sessionId, ask, cwd);
	const custom = (await loadCustomTools(cwd)).map(tool => gateExtension(tool, security, cwd, 'custom'));
	const { tools: skills } = await discoverAndCreateSkillTools(cwd).catch(() => ({ tools: [] }));
	const memoryEnabled = loadConfig(cwd).memory?.enabled !== false;
	const tools = uniqueTools([...builtin, ...custom, ...skills]).filter(tool =>
		(memoryEnabled || tool.name !== 'memory') && (ask || !['ask', 'propose_skill'].includes(tool.name)));
	return filterToolsByAgent(tools, agentName, catalog);
}
