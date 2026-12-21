import type { AgentTool } from '@mohanscodex/spectra-agent';
import { splitReadTarget } from '../tools/read-selectors.js';
import type { AgentDefinition } from './types.js';

/** Map Claude TitleCase / aliases onto Spectra tool names. */
const TOOL_ALIASES: Record<string, string> = {
	read: 'read',
	write: 'write',
	edit: 'edit',
	bash: 'bash',
	shell: 'bash',
	grep: 'grep',
	glob: 'glob',
	find: 'glob',
	ls: 'read',
	webfetch: 'web_fetch',
	web_fetch: 'web_fetch',
	websearch: 'web_search',
	task: 'task',
	todo: 'todo',
	memory: 'memory',
	propose_skill: 'propose_skill',
	skill: 'skill',
	find_skills: 'find_skills',
	// Claude TitleCase
	Read: 'read',
	Write: 'write',
	Edit: 'edit',
	Bash: 'bash',
	Shell: 'bash',
	Grep: 'grep',
	Glob: 'glob',
	WebFetch: 'web_fetch',
	Task: 'task',
	ProposeSkill: 'propose_skill',
};

export function normalizeToolName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return trimmed;
	if (Object.hasOwn(TOOL_ALIASES, trimmed)) return TOOL_ALIASES[trimmed];
	const lower = trimmed.toLowerCase();
	if (Object.hasOwn(TOOL_ALIASES, lower)) return TOOL_ALIASES[lower];
	return lower;
}

const safe = new Set(['read', 'grep', 'glob', 'web_fetch', 'web_search', 'ask', 'skill', 'find_skills', 'task']);
const queries: Record<string, string[]> = {
	memory: ['read', 'list', 'search', 'reflect'],
	lsp: ['diagnostics', 'definition', 'type_definition', 'implementation', 'references', 'hover', 'symbols', 'status', 'capabilities'],
	todo: ['view'],
	job: ['list', 'status', 'probe', 'transcript', 'wait'],
	irc: ['list'],
};

function restrictActions(tool: AgentTool, choices: string[]): AgentTool {
	const key = tool.name === 'memory' || tool.name === 'lsp' ? 'action' : 'op';
	const schema = tool.parameters as { properties: Record<string, Record<string, unknown>> };
	const properties = { ...schema.properties, [key]: { ...schema.properties?.[key], enum: choices } };
	return {
		...tool,
		promptGuidelines: undefined,
		parameters: { ...tool.parameters, properties },
		description: 'Read-only ' + tool.name + '. Available operations: ' + choices.join(', ') + '.',
		execute: async (...args) => {
			if (!choices.includes(String(args[1][key]))) return { isError: true, denied: true, content: [{ type: 'text', text: 'Operation denied by read-only role' }] };
			return tool.execute(...args);
		},
	};
}

// Keep legacy role restrictions scoped to the resource they previously controlled.
const readCapabilities = ['read', 'web_fetch', 'skill', 'find_skills'];

function readCapability(path: string): string {
	if (/^https?:\/\//i.test(path)) return 'web_fetch';
	if (/^skills:\/\//i.test(path)) return 'find_skills';
	if (/^skill:\/\//i.test(path)) {
		return /^skill:\/\/(?:[/?#]|$)/i.test(splitReadTarget(path).target) ? 'find_skills' : 'skill';
	}
	return 'read';
}

function restrictRead(tool: AgentTool, permitted: (name: string) => boolean): AgentTool {
	return {
		...tool,
		execute: async (...args) => {
			const capability = readCapability(String(args[1].path));
			if (!permitted(capability)) {
				return { isError: true, denied: true, content: [{ type: 'text', text: 'Resource denied by role: ' + capability }] };
			}
			return tool.execute(...args);
		},
	};
}

export function filterToolsByDefinition(allTools: AgentTool[], def: AgentDefinition | undefined): AgentTool[] {
	if (!def) return allTools;
	const role = def.name.toLowerCase();
	if (role === 'title') return [];
	const restricted = ['plan', 'explore', 'debug'].includes(role);
	const deny = new Set((def.disallowedTools ?? []).map(normalizeToolName));
	const allow = def.tools && new Set(def.tools.map(normalizeToolName));
	const permitted = (name: string) => !deny.has(name) && (!allow || allow.has(name));
	const result: AgentTool[] = [];
	for (const tool of allTools) {
		const name = normalizeToolName(tool.name);
		if (name === 'read' && !deny.has('read') && !readCapabilities.every(permitted)) {
			if (readCapabilities.some(permitted)) result.push(restrictRead(tool, permitted));
			continue;
		}
		if (!permitted(name)) continue;
		if (!restricted || safe.has(tool.name) || (role === 'debug' && tool.name === 'bash')) result.push(tool);
		else if (Object.hasOwn(queries, tool.name)) result.push(restrictActions(tool, queries[tool.name]));
	}
	return result;
}
