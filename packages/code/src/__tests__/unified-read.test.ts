import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Skill } from '@mohanscodex/spectra-agent';
import { filterToolsByDefinition } from '../agents/tool-filter.js';
import { createSecurityManager } from '../security/index.js';
import { SsrfGuard } from '../security/ssrf-guard.js';
import { assembleWorkspaceTools, spectraToolToAgentTool } from '../tools/index.js';
import { createReadTool } from '../tools/read.js';

const skills = new Map<string, Skill>([
	['zebra', { name: 'zebra', description: 'Wildlife\n  observations', content: 'hidden body', location: '.', tags: [], files: [] }],
	['deploy', { name: 'deploy', description: 'Publish releases ' + 'x'.repeat(200), location: '.', tags: ['deployment'],
		content: '---\nname: deploy\n---\nRelease $ARGUMENTS', files: ['guide/usage.md'] }],
]);
const read = createReadTool({ skills });
async function text(path: string, tool = read) {
	const result = await tool.execute({ path }, { toolCallId: 'test' });
	expect(result.isError).toBeFalsy();
	const block = result.content[0];
	return block?.type === 'text' ? block.text : '';
}

afterEach(() => vi.unstubAllGlobals());

describe('unified read', () => {
	it('lists sorted, bounded summaries without instructions and supports the old catalog URI', async () => {
		for (const path of ['skills://', 'skill://']) {
			const lines = (await text(path)).split('\n').slice(1);
			expect(lines).toHaveLength(2);
			expect(lines[0]).toContain('deploy \u2014 Publish releases');
			expect(lines[0].split(' \u2014 ')[1]).toHaveLength(120);
			expect(lines[1]).toContain('zebra \u2014 Wildlife observations');
			expect(lines.join('')).not.toMatch(/hidden body|ARGUMENTS|guide\/usage/);
		}
		expect(await text('skills://', createReadTool({ skills: new Map() }))).toContain('No skills available');
	});

	it('ranks matches, falls back on misses and loads instructions separately', async () => {
		const matches = await text('skills://?q=deployment');
		expect(matches).toContain('deploy \u2014');
		expect(matches).not.toContain('zebra');
		expect(await text('skills://?q=unrelatedxyz')).toContain('Wildlife observations');
		const instructions = await text('skill://deploy?args=version%202');
		expect(instructions).toContain('Release version 2');
		expect(instructions).toContain('skill://deploy/guide/usage.md');
		expect(instructions).not.toContain('name: deploy');
	});

	it('converts HTML, supports raw source and applies selectors after JSON formatting', async () => {
		const html = '<h1>Docs</h1><script>ignored</script>';
		const fetch = vi.fn()
			.mockResolvedValueOnce(new Response(html, { headers: { 'content-type': 'text/html' } }))
			.mockResolvedValueOnce(new Response(html, { headers: { 'content-type': 'text/html' } }))
			.mockResolvedValueOnce(Response.json({ name: 'fixture', other: true }));
		vi.stubGlobal('fetch', fetch);
		const page = await text('https://example.org:8080');
		expect(page).toContain('# Docs');
		expect(page).not.toContain('ignored');
		expect(fetch.mock.calls[0][0]).toBe('https://example.org:8080');
		expect(await text('https://example.org/page:raw')).toContain(html);
		const line = await text('https://example.org/data:2-2');
		expect(line).toContain('"name": "fixture"');
		expect(line).not.toContain('"other"');
	});

	it('honors the HTTP character limit and default redirect policy', async () => {
		const fetch = vi.fn()
			.mockResolvedValueOnce(new Response('abcdef'))
			.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/new' } }));
		vi.stubGlobal('fetch', fetch);
		const limited = await read.execute({ path: 'https://example.org', maxLength: 3 }, { toolCallId: 'test' });
		expect(limited.content[0]).toMatchObject({ text: expect.stringContaining('abc\n') });
		const redirect = await read.execute({ path: 'https://example.org' }, { toolCallId: 'test' });
		expect(redirect.isError).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('checks each redirect target before making another HTTP request', async () => {
		const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://localhost/' } }));
		vi.stubGlobal('fetch', fetch);
		const tool = createReadTool({ ssrfGuard: new SsrfGuard({ followRedirects: true }) });
		const result = await tool.execute({ path: 'https://example.org/' }, { toolCallId: 'test' });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('SSRF') });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('honors legacy role restrictions on each resource', async () => {
		const role = { name: 'custom', mode: 'primary' as const, description: '', prompt: '' };
		const tools = [spectraToolToAgentTool(read)];
		const [local] = filterToolsByDefinition(tools, { ...role, disallowedTools: ['WebFetch'] });
		expect((await local.execute('test', { path: 'https://example.org' })).denied).toBe(true);
		const [catalog] = filterToolsByDefinition(tools, { ...role, tools: ['find_skills'] });
		expect((await catalog.execute('test', { path: 'skills://' })).isError).toBeFalsy();
		for (const path of ['skill://deploy', 'package.json', 'https://example.org']) {
			expect((await catalog.execute('test', { path })).denied).toBe(true);
		}
	});

	it('registers only read for these resources and preserves network approval', async () => {
		const security = createSecurityManager({ approvalMode: 'write' });
		const requests: string[] = [];
		security.setListener(request => {
			requests.push(request.permission);
			security.respondToRequest(request.id, { action: 'deny' });
		});
		const tools = await assembleWorkspaceTools(security, {
			cwd: process.cwd(), model: { id: 'test', name: 'test', provider: 'test', api: 'test' },
		}, 'build');
		expect(tools.map(t => t.name).filter(n => ['read', 'skill', 'find_skills', 'web_fetch'].includes(n))).toEqual(['read']);
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const result = await tools.find(t => t.name === 'read')!.execute('test', { path: 'https://example.org' });
		expect(result.isError).toBe(true);
		expect(requests).toContain('web_fetch');
		expect(fetch).not.toHaveBeenCalled();
	});
});
