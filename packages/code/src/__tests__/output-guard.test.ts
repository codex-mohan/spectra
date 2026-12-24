import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_OUTPUT_TRUNCATE_BYTES, guardToolOutput } from '../security/output-guard.js';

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

	it('exempts tools that already bound their output', async () => {
		const put = vi.fn();
		for (const name of ['read', 'grep', 'glob']) {
			const result = await guardToolOutput(name, { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, { ...base, artifactDir: '', putArtifact: put });
			expect(result.truncated).toBe(false);
		}
		expect(put).not.toHaveBeenCalled();
	});

	it('can be disabled by setting the threshold to zero', async () => {
		const result = await guardToolOutput('shell', { content: [{ type: 'text', text: 'x'.repeat(5_000) }] }, { truncateBytes: 0, artifactDir: '' });
		expect(result.truncated).toBe(false);
	});
});
