import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ArtifactStore } from '../internal-urls/artifact-store.js';
import { DEFAULT_OUTPUT_TRUNCATE_BYTES, guardToolOutput } from '../security/output-guard.js';
import { spectraToolToAgentTool } from '../tools/index.js';

const base = { truncateBytes: 1_000 };

describe('guardToolOutput', () => {
	it('leaves small output untouched', async () => {
		const put = vi.fn();
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: 'small' }] }, { ...base, artifactDir: '', putArtifact: put });
		expect(result.truncated).toBe(false);
		expect(result.result.content[0]).toMatchObject({ text: 'small' });
		expect(put).not.toHaveBeenCalled();
	});

	it('spills the full body before trimming and keeps head and tail', async () => {
		const body = `${'a'.repeat(60_000)}MIDDLE${'z'.repeat(60_000)}`;
		const put = vi.fn(async () => '42');
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: body }] }, { ...base, artifactDir: '', putArtifact: put });

		expect(result.truncated).toBe(true);
		expect(put).toHaveBeenCalledWith(body, 'txt');
		const text = (result.result.content[0] as { text: string }).text;
		expect(text.startsWith('a')).toBe(true);
		expect(text.endsWith('z')).toBe(true);
		expect(text).toContain('artifact://42');
		expect(text).not.toContain('MIDDLE');
		expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1_000);
		expect(result.result.details).toMatchObject({ outputGuard: { truncated: true, artifactId: '42' } });
	});

	it('uses the 50 KiB default budget with a bounded head and tail preview', async () => {
		const body = `${'a'.repeat(100_000)}MIDDLE${'z'.repeat(100_000)}`;
		const put = vi.fn(async () => '43');
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: body }] }, {
			truncateBytes: DEFAULT_OUTPUT_TRUNCATE_BYTES,
			artifactDir: '',
			putArtifact: put,
		});
		const text = (result.result.content[0] as { text: string }).text;
		expect(result.truncated).toBe(true);
		expect(text.startsWith('a'.repeat(20_000))).toBe(true);
		expect(text.endsWith('z'.repeat(20_000))).toBe(true);
		expect(text).not.toContain('MIDDLE');
		expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_TRUNCATE_BYTES);
	});

	it('keeps UTF-8 previews on code-point boundaries', async () => {
		const put = vi.fn(async () => '44');
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: '😀'.repeat(2_000) }] }, {
			truncateBytes: 1_000,
			artifactDir: '',
			putArtifact: put,
		});
		const text = (result.result.content[0] as { text: string }).text;
		expect(text).not.toContain('\uFFFD');
		expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1_000);
	});

	it('bounds read, grep, glob and every other tool under the same inline budget', async () => {
		const put = vi.fn(async () => '45');
		for (const name of ['read', 'grep', 'glob']) {
			const result = await guardToolOutput(name, { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, { ...base, artifactDir: '', putArtifact: put });
			expect(result.truncated).toBe(true);
			expect(result.result.details).toMatchObject({ outputGuard: { truncated: true, artifactId: '45', bytes: 5_000 } });
			expect(Buffer.byteLength((result.result.content[0] as { text: string }).text, 'utf8')).toBeLessThanOrEqual(1_000);
		}
		expect(put).toHaveBeenCalledTimes(3);
	});

	it('preserves non-text block order while truncating text', async () => {
		const image = { type: 'image' as const, data: 'YQ==', mimeType: 'image/png' };
		const result = await guardToolOutput('custom', {
			content: [
				image,
				{ type: 'text', text: 'a'.repeat(1_000) },
				{ type: 'text', text: 'b'.repeat(1_000) },
			],
		}, { ...base, artifactDir: '', putArtifact: async () => '44' });
		expect(result.result.content.map(part => part.type)).toEqual(['image', 'text']);
		expect(result.result.content[0]).toBe(image);
		expect(Buffer.byteLength((result.result.content[1] as { text: string }).text, 'utf8')).toBeLessThanOrEqual(1_000);
	});

	it('reuses an existing spill artifact when a later guard applies a smaller budget', async () => {
		const put = vi.fn(async () => '46');
		const first = await guardToolOutput('grep', { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, {
			truncateBytes: 2_000,
			artifactDir: '',
			putArtifact: put,
		});
		const second = await guardToolOutput('grep', first.result, {
			truncateBytes: 1_000,
			artifactDir: '',
			putArtifact: put,
		});
		expect(put).toHaveBeenCalledOnce();
		expect(second.artifactId).toBe('46');
		expect(second.result.details).toMatchObject({ outputGuard: { bytes: 5_000, artifactId: '46', truncated: true } });
		expect(Buffer.byteLength((second.result.content[0] as { text: string }).text, 'utf8')).toBeLessThanOrEqual(1_000);
	});

	it('does not reuse an artifact after content was replaced while details were preserved', async () => {
		let id = 0;
		const put = vi.fn(async () => String(++id));
		const first = await guardToolOutput('grep', {
			content: [{ type: 'text', text: 'secret '.repeat(500) }],
		}, {
			truncateBytes: 500,
			artifactDir: '',
			putArtifact: put,
		});
		const changed = {
			...first.result,
			content: [{ type: 'text' as const, text: 'redacted '.repeat(500) }],
		};
		const second = await guardToolOutput('grep', changed, {
			truncateBytes: 400,
			artifactDir: '',
			putArtifact: put,
		});
		expect(put).toHaveBeenCalledTimes(2);
		expect(second.artifactId).toBe('2');
		expect(second.result.details).toMatchObject({ outputGuard: { artifactId: '2' } });
	});

	it('can be disabled by setting the threshold to zero', async () => {
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, { truncateBytes: 0, artifactDir: '' });
		expect(result.truncated).toBe(false);
	});

	it('keeps oversized output usable when artifact persistence fails', async () => {
		const result = await guardToolOutput('custom', { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, {
			...base,
			artifactDir: '',
			putArtifact: async () => { throw new Error('disk full'); },
		});
		const text = (result.result.content[0] as { text: string }).text;
		expect(result.truncated).toBe(true);
		expect(result.artifactId).toBeUndefined();
		expect(text).toContain('full output unavailable');
		expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1_000);
		expect(result.result.details).toMatchObject({
			outputGuard: { truncated: true, bytes: 5_000, artifactError: 'write_failed' },
		});
	});

	it('honors tiny budgets without emitting an oversized marker', async () => {
		const result = await guardToolOutput('custom', { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, {
			truncateBytes: 8,
			artifactDir: '',
			putArtifact: async () => '47',
		});
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength((result.result.content[0] as { text: string }).text, 'utf8')).toBeLessThanOrEqual(8);
	});

	it('wraps arbitrary workspace tools with the same artifact-backed limit', async () => {
		const cwd = mkdtempSync(join(tmpdir(), 'spectra-output-guard-'));
		try {
			const tool = spectraToolToAgentTool({
				name: 'custom_large',
				description: 'Returns oversized text',
				parameters: z.object({}),
				execute: async () => ({ content: [{ type: 'text', text: 'z'.repeat(70 * 1024) }] }),
			}, undefined, cwd);
			const result = await tool.execute('call', {}, undefined, undefined, {});
			const text = (result.content[0] as { text: string }).text;
			expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_TRUNCATE_BYTES);
			expect(text).toContain('artifact://');
			expect(result.details).toMatchObject({ outputGuard: { truncated: true } });
			expect(readdirSync(join(cwd, '.spectra', 'artifacts'))).toContain('0.txt');
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it('allocates distinct artifacts for concurrent spills', async () => {
		const artifactDir = mkdtempSync(join(tmpdir(), 'spectra-artifacts-'));
		try {
			const store = new ArtifactStore(artifactDir);
			const results = await Promise.all(Array.from({ length: 6 }, (_, index) =>
				guardToolOutput('custom', {
					content: [{ type: 'text', text: `body-${index}-` + 'x'.repeat(2_000) }],
				}, {
					truncateBytes: 100,
					artifactDir,
					putArtifact: (content, extension) => store.put(content, index % 2 ? 'json' : extension),
				}),
			));
			const ids = results.map(result => result.artifactId!);
			expect(new Set(ids).size).toBe(ids.length);
			for (const [index, id] of ids.entries()) {
				const path = await store.pathFor(id);
				expect(path).toBeDefined();
				expect(readFileSync(path!, 'utf8')).toContain(`body-${index}-`);
			}
		} finally {
			rmSync(artifactDir, { recursive: true, force: true });
		}
	});
});
