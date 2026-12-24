import { describe, expect, it, vi } from 'vitest';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { getToolStreamingDisplay } from '../tools/index.js';
import { toolIcon } from '../tui/utils/icons.js';
import { c } from '../tui/tokens.js';
import { isRecord, parseToolArguments, toolResultText } from '../tui/live-tool-streaming.js';
import { renderMessageView } from '../tui/components/message.js';

vi.mock('@opentui/core', () => ({
	RGBA: { fromHex: (color: string) => color },
	SyntaxStyle: { fromStyles: (styles: unknown) => styles },
}));

function findIntrinsic(node: ReactNode, type: string): ReactElement<unknown>[] {
	if (!isValidElement(node)) return [];
	const matches = typeof node.type === 'string' && node.type === type ? [node] : [];
	if (!isRecord(node.props) || !('children' in node.props)) return matches;
	return Children.toArray(node.props.children).reduce<ReactElement<unknown>[]>(
		(found, child) => [...found, ...findIntrinsic(child, type)],
		matches,
	);
}

function textContent(node: ReactNode): string {
	if (!isValidElement(node)) return String(node ?? '');
	return Children.toArray(elementProps(node).children as ReactNode).map(textContent).join('');
}

function elementProps(element: ReactElement<unknown>): Record<string, unknown> {
	return isRecord(element.props) ? element.props : {};
}

describe('live tool streaming', () => {
	it('recovers partial write content while JSON arguments are incomplete', () => {
		const args = parseToolArguments(
			'{"path":"src/example.ts","content":"export const answer =',
			{},
		);

		expect(args).toEqual({
			path: 'src/example.ts',
			content: 'export const answer =',
		});
	});

	it('recovers partial edit match and replacement content', () => {
		const args = parseToolArguments(
			'{"path":"src/example.ts","oldString":"const oldValue = 1;","newString":"const newValue',
			{},
		);

		expect(args).toEqual({
			path: 'src/example.ts',
			oldString: 'const oldValue = 1;',
			newString: 'const newValue',
		});
	});

	it('falls back safely when a fragment cannot form an object', () => {
		const fallback = { path: 'src/fallback.ts' };
		expect(parseToolArguments('not-json', fallback)).toBe(fallback);
	});

	it('joins streamed text blocks and ignores unsupported result content', () => {
		expect(toolResultText([
			{ type: 'text', text: 'stdout' },
			{ type: 'image', data: 'ignored' },
			{ type: 'text', text: 'stderr' },
		])).toBe('stdout\nstderr');
	});

	it('opts in only tools with useful live displays', () => {
		expect(getToolStreamingDisplay('edit')).toEqual({ arguments: true });
		expect(getToolStreamingDisplay('write')).toEqual({ arguments: true });
		expect(getToolStreamingDisplay('bash')).toEqual({ arguments: true, output: true });
		expect(getToolStreamingDisplay('read')).toBeUndefined();
	});

	it('renders job status as a structured card with a display title', () => {
		const view = renderMessageView({
			msg: {
				id: 'job-1',
				role: 'tool',
				content: 'tool-call_abcdefghijklmnopqrstuvwxyz  bash  running  7.9s  Bash port control\nstate: running\ngeneration: 0\nretries: 0',
				streaming: false,
				toolName: 'job',
				toolCallId: 'job-1',
				toolArguments: { op: 'status', id: 'tool-call_abcdefghijklmnopqrstuvwxyz' },
				toolDetails: {
					job: {
						id: 'tool-call_abcdefghijklmnopqrstuvwxyz',
						agent: 'bash',
						state: 'running',
						description: 'Bash port control',
						queuedAt: Date.now() - 7900,
						generation: 0,
						retryAttempts: 0,
					},
				},
			},
		});
		const rendered = typeof view.type === 'function' ? (view.type as (props: unknown) => ReactNode)(view.props) : view;
		const text = findIntrinsic(rendered, 'text')
			.map(textContent)
			.join(' ');
		expect(text).toContain('Job status');
		expect(text).toContain('Bash port control');
		expect(text).toContain('running');
		expect(text).not.toContain('state: running');
		expect(text).not.toContain('tool-call_abcdefghijklmnopqrstuvwxyz');
	});

	it('renders partial write content through the streaming code view', () => {
		const view = renderMessageView({
			msg: {
				id: 'write-1',
				role: 'tool',
				content: '',
				streaming: true,
				toolName: 'write',
				toolCallId: 'write-1',
				toolArguments: { path: 'src/example.ts', content: 'export const answer =' },
				toolArgumentsComplete: false,
			},
		});
		const code = findIntrinsic(view, 'code');

		expect(code).toHaveLength(1);
		expect(elementProps(code[0])).toMatchObject({
			content: 'export const answer =',
			filetype: 'typescript',
			streaming: true,
			drawUnstyledText: false,
		});
	});

	it('keeps the tool glyph on the title line, not the command body', () => {
		const view = renderMessageView({
			msg: {
				id: 'bash-exit',
				role: 'tool',
				content: 'done',
				streaming: false,
				toolName: 'bash',
				toolCallId: 'bash-exit',
				toolArguments: { command: 'Get-Process', description: 'Live check of Cloudflare ports' },
				toolArgumentsComplete: true,
				exitCode: 0,
			},
		});
		const texts = findIntrinsic(view, 'text').map((node) => ({
			content: Children.toArray(elementProps(node).children).join(''),
			props: elementProps(node),
		}));
		const exit = texts.find((text) => text.content.includes('Exit 0'));
		const title = texts.find((text) => text.content.includes('Bash'));
		const description = texts.find((text) => text.content.includes('Live check of Cloudflare ports'));
		const command = findIntrinsic(view, 'code');
		expect(exit?.props).toMatchObject({ wrapMode: 'none', flexShrink: 0, paddingRight: 1 });
		expect(title?.content).toContain(toolIcon('bash').glyph);
		expect(description?.props).toMatchObject({ wrapMode: 'none', truncate: true });
		expect(elementProps(command[0]).content).toBe('Get-Process');
	});

	it('shows the assistant footer only on the turn-ending message', () => {
		const intermediate = renderMessageView({
			msg: {
				id: 'assistant-1',
				role: 'assistant',
				content: 'Waiting on the tool.',
				streaming: false,
				turnTokens: { input: 900, output: 90 },
			},
		});
		const intermediateText = findIntrinsic(intermediate, 'text')
			.map(textContent)
			.join(' ');
		expect(intermediateText).not.toContain('↑900');

		const final = renderMessageView({
			msg: {
				id: 'assistant-2',
				role: 'assistant',
				content: 'Done.',
				streaming: false,
				turnStatus: 'completed',
				turnTokens: { input: 900, output: 90 },
				turnTotals: { input: 2400, output: 210, cacheRead: 600 },
				turnDurationMs: 12_000,
			},
		});
		const finalText = findIntrinsic(final, 'text')
			.map(textContent)
			.join(' ');
		expect(finalText).toContain('↑2400 ↓210 ⟳600');
		expect(finalText).toContain('12.0s');
		expect(finalText).not.toContain('↑900');
	});

	it('keeps partial assistant text and shows the structured failure reason', () => {
		const view = renderMessageView({
			msg: {
				id: 'assistant-failed',
				role: 'assistant',
				content: 'Partial answer',
				streaming: false,
				turnStatus: 'error',
				turnReason: 'Network connection reset',
				model: 'test-model',
				agent: 'build',
				turnDurationMs: 1_200,
				turnTokens: { input: 20, output: 7 },
			},
		});
		const text = findIntrinsic(view, 'text')
			.map(textContent)
			.join(' ');

		expect(text).toContain('Partial answer');
		expect(text).toContain('Request failed');
		expect(text).toContain('Network connection reset');
	});

	it('counts only hidden output lines, expands both command and output and shows one collapse control above timing', () => {
		const command = 'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion,VideoProcessor,CurrentHorizontalResolution,CurrentVerticalResolution\nforeach ($gpu in $gpus) { Write-Output $gpu.Name }';
		const output = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n');
		const toggleExpanded = vi.fn();
		const onHoverChange = vi.fn();
		const msg = {
			id: 'bash-expand',
			role: 'tool' as const,
			content: output,
			streaming: false,
			toolName: 'bash',
			toolCallId: 'bash-expand',
			toolArguments: { command },
			toolArgumentsComplete: true,
			exitCode: 0,
			wallTimeMs: 2140,
			timeoutMs: 1_800_000,
		};

		const collapsed = renderMessageView({
			msg, width: 60, expanded: false, toggleExpanded, hovered: false, onHoverChange,
		});
		const card = elementProps(findIntrinsic(collapsed, 'box')[0]!);
		expect(card.backgroundColor).toBe(c.bgTool);
		expect(card.onMouseDown).toBeUndefined();
		(card.onMouseOver as () => void)();
		expect(onHoverChange).toHaveBeenLastCalledWith(true);
		(card.onMouseOut as () => void)();
		expect(onHoverChange).toHaveBeenLastCalledWith(false);
		const release = card.onMouseUp as (event: unknown) => void;
		const mouse = (selection = '', isDragging = false, button = 0) => ({
			button, isDragging, target: { ctx: { getSelection: () => ({ getSelectedText: () => selection }) } },
		});
		release(mouse('selected command'));
		release(mouse('', false, 2));
		expect(toggleExpanded).not.toHaveBeenCalled();
		release(mouse('', true));
		expect(toggleExpanded).toHaveBeenCalledOnce();

		const collapsedTexts = findIntrinsic(collapsed, 'text').map(textContent);
		const collapsedText = collapsedTexts.join(' ');
		expect(collapsedTexts.slice(-4)).toEqual([
			'(10 earlier lines)', expect.stringContaining('line 20'), 'expand', 'Wall: 2.14s | Timeout: 1800s',
		]);
		expect(collapsedText).not.toContain('line 1\n');
		expect(collapsedText).not.toContain('expand command');
		const commandPreview = collapsedTexts.find(text => text.includes('Get-CimInstance'));
		expect(commandPreview).toMatch(/\u2026$/);
		expect(card).toMatchObject({ width: '100%', paddingX: 2, paddingY: 1, gap: 1, overflow: 'hidden' });

		const expanded = renderMessageView({ msg, width: 60, expanded: true, toggleExpanded, hovered: true });
		const boxes = findIntrinsic(expanded, 'box').map(elementProps);
		expect(boxes[0].backgroundColor).toBe(c.bgToolHover);
		const collapse = boxes[0].onMouseUp as (event: unknown) => void;
		collapse(mouse('selected output'));
		expect(toggleExpanded).toHaveBeenCalledOnce();
		collapse(mouse());
		expect(toggleExpanded).toHaveBeenCalledTimes(2);
		const texts = findIntrinsic(expanded, 'text');
		expect(texts.map(textContent)).toContain(command);
		expect(texts.filter(node => textContent(node) === 'collapse')).toHaveLength(1);
		expect(texts.some(node => elementProps(node).onMouseDown || elementProps(node).onMouseUp)).toBe(false);
		expect(texts.map(textContent).slice(-3)).toEqual([output, 'collapse', 'Wall: 2.14s | Timeout: 1800s']);
		expect(elementProps(texts.at(-2)!).fg).toBe(c.accent);
		expect(elementProps(texts.find(node => textContent(node) === output)!)).toMatchObject({
			fg: c.text, width: '100%', minWidth: 0, wrapMode: 'char', selectable: true,
		});

		for (const content of ['', 'done']) {
			const short = renderMessageView({ msg: { ...msg, content }, width: 60, toggleExpanded });
			expect(findIntrinsic(short, 'text').map(textContent).slice(-3)).toEqual([
				content || 'No output', 'expand', 'Wall: 2.14s | Timeout: 1800s',
			]);
			expect(textContent(short)).not.toContain('earlier lines');
			const simple = renderMessageView({ msg: { ...msg, content, toolArguments: { command: 'ls' } }, width: 60, toggleExpanded });
			expect(findIntrinsic(simple, 'box').some(box => elementProps(box).onMouseUp)).toBe(false);
		}
	});

	it('allows expanding a single long shell line without an earlier-line count', () => {
		const content = 'x'.repeat(4000);
		const msg = { id: 'wide', role: 'tool' as const, toolName: 'shell', toolArguments: { command: 'ls' }, content };
		const preview = renderMessageView({ msg, width: 38 });
		expect(textContent(preview)).toContain('expand');
		expect(textContent(preview)).not.toContain('earlier lines');
		expect(textContent(renderMessageView({ msg, width: 38, expanded: true }))).toContain(content);
	});

	it('disables unstyled preview for streaming bash commands', () => {
		const view = renderMessageView({
			msg: {
				id: 'bash-1',
				role: 'tool',
				content: '',
				streaming: true,
				toolName: 'bash',
				toolCallId: 'bash-1',
				toolArguments: { command: 'Get-Process' },
				toolArgumentsComplete: false,
			},
		});
		const code = findIntrinsic(view, 'code').map(elementProps);
		expect(code).toContainEqual(expect.objectContaining({
			content: 'Get-Process',
			filetype: 'bash',
			streaming: true,
			drawUnstyledText: false,
		}));
	});

	it('renders partial edit match and replacement as streaming code', () => {
		const view = renderMessageView({
			msg: {
				id: 'edit-1',
				role: 'tool',
				content: '',
				streaming: true,
				toolName: 'edit',
				toolCallId: 'edit-1',
				toolArguments: {
					path: 'src/example.ts',
					oldString: 'const oldValue = 1;',
					newString: 'const newValue',
				},
				toolArgumentsComplete: false,
			},
		});
		const code = findIntrinsic(view, 'code').map(elementProps);

		expect(code).toHaveLength(2);
		expect(code).toEqual(expect.arrayContaining([
			expect.objectContaining({ content: 'const oldValue = 1;', filetype: 'typescript', streaming: true, drawUnstyledText: false }),
			expect.objectContaining({ content: 'const newValue', filetype: 'typescript', streaming: true, drawUnstyledText: false }),
		]));
	});
});
