import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeFileHash } from '../tools/hashline/format.js';
import { Patch } from '../tools/hashline/input.js';
import { Patcher } from '../tools/hashline/patcher.js';
import { InMemoryFilesystem, NodeFilesystem } from '../tools/hashline/fs.js';
import { InMemorySnapshotStore } from '../tools/hashline/snapshots.js';
import type { BlockSpan } from '../tools/hashline/types.js';

interface ReadSpec {
	path: string;
	lines?: 'all' | string | number[];
	text?: string;
}

interface SectionExpectation {
	op?: 'create' | 'update' | 'delete' | 'noop';
	after?: string;
	firstChangedLine?: number;
	moveDest?: string;
	warningsInclude?: string[];
	warningsExclude?: string[];
	blockResolutions?: Array<{ anchorLine: number; start: number; end: number; op: string }>;
}

interface CorpusCase {
	name: string;
	files: Record<string, string>;
	reads?: ReadSpec[];
	tag?: { path: string; text?: string };
	patch: string;
	blockSpans?: Record<string, Record<string, [number, number]>>;
	denyTagRecovery?: boolean;
	failWrites?: string[];
	expect: {
		error?: string;
		sections?: SectionExpectation[];
		files?: Record<string, string | null>;
	};
}

class CorpusFilesystem extends InMemoryFilesystem {
	constructor(
		files: Iterable<readonly [string, string]>,
		private readonly failWrites: ReadonlySet<string>,
		private readonly denyRecovery: boolean,
	) {
		super(files);
	}

	override async writeText(path: string, content: string) {
		if (this.failWrites.has(path)) throw new Error(`simulated write failure: ${path}`);
		return super.writeText(path, content);
	}

	override allowTagPathRecovery(): boolean {
		return !this.denyRecovery;
	}
}

function seenLines(text: string, spec: ReadSpec['lines']): number[] | undefined {
	if (spec === undefined) return undefined;
	if (spec === 'all') return Array.from({ length: text.split('\n').length }, (_, index) => index + 1);
	if (typeof spec === 'string') {
		const match = /^(\d+)-(\d+)$/.exec(spec);
		if (!match) throw new Error(`Invalid line range: ${spec}`);
		const start = Number(match[1]);
		const end = Number(match[2]);
		return Array.from({ length: end - start + 1 }, (_, index) => start + index);
	}
	return spec;
}

function loadCases(): CorpusCase[] {
	const directory = join(__dirname, 'corpus', 'hashline');
	return readdirSync(directory)
		.filter((file) => file.endsWith('.json'))
		.sort()
		.flatMap((file) => {
			const parsed: unknown = JSON.parse(readFileSync(join(directory, file), 'utf8'));
			if (!Array.isArray(parsed)) throw new Error(`${file} must contain an array`);
			return parsed as CorpusCase[];
		});
}

const nodeDirs: string[] = [];
afterEach(() => {
	for (const directory of nodeDirs.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

describe('hashline regression corpus', () => {
	for (const testCase of loadCases()) {
		it(testCase.name, async () => {
			const filesystem = new CorpusFilesystem(
				Object.entries(testCase.files),
				new Set(testCase.failWrites ?? []),
				testCase.denyTagRecovery === true,
			);
			const snapshots = new InMemorySnapshotStore();
			for (const read of testCase.reads ?? []) {
				const text = read.text ?? testCase.files[read.path];
				if (text === undefined) throw new Error(`read names unknown file: ${read.path}`);
				snapshots.record(read.path, text, seenLines(text, read.lines));
			}
			const tagPath = testCase.tag?.path ?? testCase.reads?.[0]?.path;
			if (!tagPath) throw new Error('case needs a read or tag path');
			const tagText = testCase.tag?.text ?? testCase.files[tagPath];
			if (tagText === undefined) throw new Error(`tag names unknown file: ${tagPath}`);
			const tag = computeFileHash(tagText);
			if (testCase.tag?.text !== undefined) snapshots.record(tagPath, tagText, seenLines(tagText, 'all'));
			const patch = Patch.parse(
				testCase.patch
					.replaceAll(/#TAG:([^\]]+)/g, (_match, path: string) => {
						const head = snapshots.head(path);
						if (!head) throw new Error(`No recorded tag for ${path}`);
						return `#${head.hash}`;
					})
					.replaceAll('#TAG', `#${tag}`),
			);
			const resolver = testCase.blockSpans
				? (request: { path: string; line: number }): BlockSpan | null => {
					const span = testCase.blockSpans?.[request.path]?.[String(request.line)];
					return span ? { start: span[0], end: span[1] } : null;
				}
				: undefined;
			const patcher = new Patcher({ fs: filesystem, snapshots, blockResolver: resolver });
			let result: Awaited<ReturnType<Patcher['apply']>> | undefined;
			let failure: unknown;
			try {
				result = await patcher.apply(patch);
			} catch (error) {
				failure = error;
			}
			if (testCase.expect.error) {
				expect(failure instanceof Error ? failure.message : String(failure)).toContain(testCase.expect.error);
			} else {
				expect(failure).toBeUndefined();
			}
			for (const [index, expected] of (testCase.expect.sections ?? []).entries()) {
				const section = result?.sections[index];
				expect(section, `section ${index}`).toBeDefined();
				if (!section) continue;
				if (expected.op) expect(section.op).toBe(expected.op);
				if (expected.after !== undefined) expect(section.after).toBe(expected.after);
				if (expected.firstChangedLine !== undefined) expect(section.firstChangedLine).toBe(expected.firstChangedLine);
				if (expected.moveDest !== undefined) expect(section.moveDest).toBe(expected.moveDest);
				for (const warning of expected.warningsInclude ?? [])
					expect(section.warnings.join('\n'), JSON.stringify(section.warnings)).toContain(warning);
				for (const warning of expected.warningsExclude ?? [])
					expect(section.warnings.join('\n'), JSON.stringify(section.warnings)).not.toContain(warning);
				if (expected.blockResolutions) expect(section.blockResolutions).toEqual(expected.blockResolutions);
			}
			if (testCase.expect.sections) expect(result?.sections.length).toBe(testCase.expect.sections.length);
			for (const [path, expected] of Object.entries(testCase.expect.files ?? {})) {
				expect(filesystem.get(path), path).toBe(expected === null ? undefined : expected);
			}
		});
	}

	it('preserves BOM and CRLF through the Node filesystem', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'spectra-hashline-corpus-'));
		nodeDirs.push(directory);
		const path = join(directory, 'bom.ts');
		writeFileSync(path, '\uFEFFconst a = 1;\r\nconst b = 2;\r\n', 'utf8');
		const snapshots = new InMemorySnapshotStore();
		const hash = snapshots.record(path, 'const a = 1;\nconst b = 2;\n', [1, 2]);
		const patcher = new Patcher({ fs: new NodeFilesystem(), snapshots });
		const result = await patcher.apply(Patch.parse(`[${path}#${hash}]\nSWAP 2.=2:\n+const b = 3;`));
		expect(result.sections[0].persisted).toBe('\uFEFFconst a = 1;\r\nconst b = 3;\r\n');
		expect(readFileSync(path, 'utf8')).toBe('\uFEFFconst a = 1;\r\nconst b = 3;\r\n');
	});
});
