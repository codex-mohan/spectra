import { commandPreview, outputPreview } from '../utils/overflow.js';
import { jobMeters } from '../../services/turn-meter.js';
import { jobRegistry } from '../../services/job-registry.js';
import { useActivityClock } from '../hooks/use-activity-clock.js';
import { cacheLabel, type TurnUsage } from '../utils/turn-usage.js';
import { memo, useState } from 'react';
import { c, mdStyle, mdStyleMuted, SPINNER } from '../theme.js';
import type { ChatMessage, ContentBlock, TodoPhase, TodoState, TodoStatus } from '../types.js';
import type { PromptAttachment } from '../prompt-bar.js';
import stripAnsi from 'strip-ansi';
import { basename, isAbsolute, relative } from 'path';
import clipboard from 'clipboardy';
import { filetype } from '../utils/filetype.js';
import { formatAttachmentBadge, formatAttachmentMetadata, getDisplayIcon, getFileIcon, getFileVisual } from '../utils/file-visuals.js';
import { askToolDetailsSchema, type AskQuestionResult } from '../../tools/ask.js';
import { showToast } from './toast.js';
import { prepareMarkdown } from '../utils/markdown-render.js';
import { iconForJob, toolIcon } from '../utils/icons.js';
import { backgroundCompletion, backgroundCompletionTitle } from '../utils/background-completion.js';

// OpenCode-style SplitBorder — only vertical bar on the left
const SB = {
	vertical: '┃',
	topLeft: '',
	bottomLeft: '',
	topRight: '',
	bottomRight: '',
	horizontal: ' ',
	bottomT: '',
	topT: '',
	cross: '',
	leftT: '',
	rightT: '',
};

function ToolTitleRow({ icon, toolName, toolColor, fileName }: {
	icon: string; toolName: string; toolColor: string; fileName?: string;
}) {
	const split = fileName ? Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1 : 0;
	const fileVisual = fileName ? getFileVisual({ filename: fileName, mime: 'application/octet-stream' }) : undefined;
	const fileIcon = fileName ? getDisplayIcon({ filename: fileName, mime: 'application/octet-stream' }) : undefined;
	return (
		<box flexDirection="row" gap={0} flexShrink={1} overflow="hidden">
			<text fg={toolColor} flexShrink={0}>{icon} {toolName}</text>
			{fileName && fileVisual && fileIcon ? (
				<>
					<text fg={fileVisual.color} flexShrink={0}> {fileIcon}</text>
					<text fg={fileVisual.color} wrapMode="none" truncate flexShrink={1}> <span fg={c.text}>{fileName.slice(0, split)}</span>{fileName.slice(split)}</text>
				</>
			) : null}
		</box>
	);
}

const MAX_SHELL_LINES = 10;
const MAX_GENERIC_LINES = 3;

function DiffContent(props: { text: string; filePath?: string }) {
	const ft = props.filePath ? filetype(props.filePath) : undefined;
	return (
		<diff
			diff={props.text}
			view="unified"
			syntaxStyle={mdStyle}
			{...(ft ? { filetype: ft } : {})}
			showLineNumbers={true}
			fg={c.text}
			addedBg={c.diffAddBg}
			removedBg={c.diffRemoveBg}
			contextBg={c.diffContextBg}
			addedSignColor={c.diffAddSign}
			removedSignColor={c.diffRemoveSign}
			lineNumberFg={c.diffLineNumber}
			lineNumberBg={c.diffLineNumberBg}
			addedLineNumberBg={c.diffAddLineNumberBg}
			removedLineNumberBg={c.diffRemoveLineNumberBg}
			wrapMode="none"
		/>
	);
}

/** Braille spinner used in tool headers while a tool is still running. Reserves the right-edge status slot. */
function usageSpans(usage: TurnUsage, estimated = false) {
	const cache = cacheLabel(usage);
	return <>
		<span fg={c.inputTokens}>{estimated ? '~' : ''}↑{usage.input}</span>
		<span fg={c.outputTokens}> ↓{usage.output}</span>
		{cache && <span fg={c.purple}> {cache}</span>}
	</>;
}

function JobProgress({ ids }: { ids: string[] }) {
	const jobs = ids.flatMap(id => jobRegistry.get(id) ?? []);
	const active = jobs.some(job => job.state === 'queued' || job.state === 'running');
	useActivityClock(active);
	return <>{jobs.map(job => {
		const meter = jobMeters.get(job);
		const usage = meter?.snapshot();
		const running = job.state === 'running';
		return <box key={job.id} flexDirection="row" paddingLeft={2} height={1} gap={1}>
			{running && <ToolSpinner color={c.accent} />}
			<text fg={c.text} wrapMode="none" truncate flexShrink={1}>{job.description}</text>
			<text fg={c.subtext} flexShrink={0}>
				<span fg={jobStateColor(job.state)}>{running ? meter?.activity ?? 'Starting' : job.state}</span>
				{usage && <> · {(usage.elapsedMs / 1000).toFixed(1)}s · {usageSpans(usage, usage.estimated)}</>}
			</text>
		</box>;
	})}</>;
}

function ToolSpinner({ color = c.accent, leading = false }: { color?: string; leading?: boolean }) {
	const frame = Math.floor(useActivityClock(true) / 100) % SPINNER.length;
	return <text fg={color} flexShrink={0} wrapMode="none" paddingRight={1}>{leading ? ` ${SPINNER[frame]}` : SPINNER[frame]}</text>;
}

function InlineTool(props: { icon: string; title: string; titleContent?: any; meta?: string; color?: string; titleColor?: string; marginTop?: number; status?: 'success' | 'error'; running?: boolean }) {
	const statusIcon = props.status === 'success' ? '✓' : props.status === 'error' ? '✗' : '';
	const statusColor = props.status === 'success' ? c.success : props.status === 'error' ? c.error : undefined;
	return (
		<box flexDirection="row" paddingLeft={3} marginTop={props.marginTop ?? 0} overflow="hidden">
			<box flexDirection="row" flexShrink={1} overflow="hidden">
				{props.titleContent || <><text fg={props.titleColor || c.tool} flexShrink={0}>{props.icon} </text><text fg={props.titleColor || c.tool} wrapMode="none" truncate flexShrink={1}>{props.title}</text></>}
			</box>
			{props.meta ? <text fg={props.color || c.dim} flexShrink={0} wrapMode="none"> {props.meta}</text> : null}
			{props.running ? <ToolSpinner leading color={statusColor ?? props.color ?? c.accent} /> : statusIcon ? <text fg={statusColor} flexShrink={0} wrapMode="none" paddingRight={1}> {statusIcon}</text> : null}
		</box>
	);
}

function BlockTool(props: { title: string; titleContent?: any; titleColor?: string; borderColor?: string; children: any; marginTop?: number; status?: 'success' | 'error'; running?: boolean }) {
	const statusIcon = props.status === 'success' ? '✓' : props.status === 'error' ? '✗' : '';
	const statusColor = props.status === 'success' ? c.success : props.status === 'error' ? c.error : undefined;
	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={props.marginTop ?? 1}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={props.borderColor || c.tool}
		>
			<box flexDirection="row" paddingLeft={1} gap={0} overflow="hidden">
				<box flexDirection="row" flexGrow={1} flexShrink={1} overflow="hidden">
					{props.titleContent || <text fg={props.titleColor || c.tool} wrapMode="none" truncate flexShrink={1}>{props.title}</text>}
				</box>
				{props.running ? <ToolSpinner color={statusColor ?? props.borderColor ?? c.accent} /> : statusIcon ? <text fg={statusColor} flexShrink={0} wrapMode="none" paddingLeft={1} paddingRight={1}>{statusIcon}</text> : null}
			</box>
			<box paddingLeft={2}>{props.children}</box>
		</box>
	);
}

function TruncatedContent(props: { text: string; maxLines: number; color?: string; width: number; tail?: boolean }) {
	const [expanded, setExpanded] = useState(false);
	const preview = outputPreview(props.text, props.width, props.maxLines, !!props.tail);
	return (
		<box flexDirection="column" onMouseDown={preview.overflow ? () => setExpanded(!expanded) : undefined}>
			{!expanded && props.tail && preview.hidden > 0 && <text fg={c.dim}>({preview.hidden} earlier lines)</text>}
			<text fg={props.color || c.text} wrapMode="char">{expanded ? props.text : preview.text}</text>
			{preview.overflow ? <text fg={c.dim}>{expanded ? 'click to collapse' : 'click to expand'}</text> : null}
		</box>
	);
}

function formatValidationError(output: string): string[] | null {
	if (!output.startsWith('Argument validation failed:') && !output.includes('Invalid arguments for tool')) return null;
	const issuesStart = output.indexOf('[');
	if (issuesStart < 0) return [output.split('\n')[0]];
	try {
		const issues = JSON.parse(output.slice(issuesStart)) as Array<{ path?: unknown[]; message?: string; expected?: string; received?: string }>;
		return issues.map((issue) => {
			const path = issue.path?.length ? issue.path.join('.') : 'arguments';
			if (issue.expected && issue.received) return `${path}: expected ${issue.expected}, got ${issue.received}`;
			return `${path}: ${issue.message || 'invalid value'}`;
		});
	} catch {
		return [output.split('\n')[0]];
	}
}

function ValidationErrorTool({ toolName, output, marginTop }: { toolName: string; output: string; marginTop: number }) {
	const lines = formatValidationError(output) || ['Invalid arguments'];
	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={c.error}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={c.error}>{toolName}</text>
				<text fg={c.error}>invalid arguments ✕</text>
			</box>
			<box flexDirection="column" paddingLeft={2}>
				{lines.map((line, i) => <text key={`validation-${i}`} fg={c.error}>{line}</text>)}
				{toolName === 'todo' ? (
					<text fg={c.dim}>Example: {"{\"op\":\"add_phase\",\"phase\":{\"id\":\"phase-2\",\"title\":\"Advanced Operations\",\"tasks\":[]}}"}</text>
				) : null}
			</box>
		</box>
	);
}

function displayTodoTitle(title: string): string {
	const trimmed = title.trim();
	if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return title;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && typeof (parsed as { title?: unknown }).title === 'string') {
			return (parsed as { title: string }).title;
		}
	} catch {}
	return title;
}


function statusMark(status: TodoStatus): string {
	if (status === 'done') return '✓';
	if (status === 'in_progress') return '•';
	if (status === 'dropped') return '✕';
	return '□';
}

function statusColor(status: TodoStatus): string {
	if (status === 'done') return c.success;
	if (status === 'in_progress') return c.warn;
	if (status === 'dropped') return c.error;
	return c.dim;
}

function roman(n: number): string {
	const numerals: Array<[number, string]> = [
		[10, 'X'],
		[9, 'IX'],
		[5, 'V'],
		[4, 'IV'],
		[1, 'I'],
	];
	let value = n;
	let out = '';
	for (const [amount, label] of numerals) {
		while (value >= amount) {
			out += label;
			value -= amount;
		}
	}
	return out || String(n);
}

function countTasks(state: TodoState): { total: number; done: number } {
	const tasks = state.phases.flatMap((phase) => phase.tasks);
	return { total: tasks.length, done: tasks.filter((task) => task.status === 'done').length };
}

function TodoPhaseView({ phase, index }: { phase: TodoPhase; index: number }) {
	return (
		<box flexDirection="column">
			<box flexDirection="row" gap={1}>
				<text fg={c.accent} attributes={1}>{roman(index + 1)}.</text>
				<text fg={c.accent} attributes={1}>{displayTodoTitle(phase.title)}</text>
			</box>
			{phase.tasks.map((task, taskIndex) => {
				const last = taskIndex === phase.tasks.length - 1;
				const color = statusColor(task.status);
				return (
					<box key={task.id} flexDirection="row" paddingLeft={2} gap={0}>
						<text fg={c.dim}>{last ? '└─ ' : '├─ '}</text>
						<text fg={color}>{statusMark(task.status)}</text>
						<text fg={task.status === 'done' || task.status === 'dropped' ? c.dim : c.text}> {displayTodoTitle(task.title)}</text>
						<text fg={c.dim}> </text>
						<text fg={c.subtext}>#{task.id}</text>
					</box>
				);
			})}
		</box>
	);
}

function TodoToolView({ state, running, marginTop }: { state: TodoState; running: boolean; marginTop: number }) {
	const counts = countTasks(state);
	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={c.accent}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={c.accent}>☑</text>
				<text fg={c.accent} attributes={1}>Todo</text>
				<text fg={c.dim}>{counts.done}/{counts.total} tasks</text>
				{running ? <ToolSpinner color={c.accent} /> : null}
			</box>
			<box flexDirection="column" paddingLeft={2}>
				{state.phases.length === 0 ? (
					<text fg={c.dim}>No todos</text>
				) : (
					state.phases.map((phase, index) => <TodoPhaseView key={phase.id} phase={phase} index={index} />)
				)}
			</box>
		</box>
	);
}

function normalizeAskResults(details: Record<string, unknown> | undefined): AskQuestionResult[] {
	const parsed = askToolDetailsSchema.safeParse(details);
	return parsed.success ? parsed.data.results : [];
}

function AskToolView({ details, marginTop }: { details: Record<string, unknown>; marginTop: number }) {
	const results = normalizeAskResults(details);
	return (
		<BlockTool title="? Ask" titleColor={c.accent} borderColor={c.accent} marginTop={marginTop} status="success">
			<box flexDirection="column" gap={1}>
				{results.map((result) => {
					const selected = new Set(result.selectedOptions);
					return (
						<box key={result.id} flexDirection="column">
							<text fg={c.text} attributes={1}>{result.question}</text>
							{result.options.map((option) => {
								const active = selected.has(option);
								const marker = result.multi ? (active ? '☑' : '☐') : (active ? '●' : '○');
								return (
									<box key={option} flexDirection="row" paddingLeft={1} gap={1}>
										<text fg={active ? c.success : c.dim}>{marker}</text>
										<text fg={active ? c.text : c.dim}>{option}</text>
									</box>
								);
							})}
							{result.customInput !== undefined && (
								<box flexDirection="row" paddingLeft={1} gap={1}>
									<text fg={c.success}>↳</text>
									<text fg={c.text}>{result.customInput}</text>
								</box>
							)}
						</box>
					);
				})}
			</box>
		</BlockTool>
	);
}

const MEMORY_SCOPES: Record<string, { icon: string; label: string; color: string }> = {
	memory: { icon: '🧠', label: 'Memory', color: c.accent },
	user: { icon: '👤', label: 'User', color: c.info },
	project: { icon: '📁', label: 'Project', color: c.success },
};

function parseMemoryOutput(output: string): { entries: string[]; used: number; limit: number } | null {
	const usageMatch = output.match(/(\d+)\/(\d+)\s*chars/);
	if (!usageMatch) return null;
	const used = parseInt(usageMatch[1], 10);
	const limit = parseInt(usageMatch[2], 10);
	const colonIdx = output.indexOf(':\n\n');
	if (colonIdx !== -1) {
		const entries = output.slice(colonIdx + 3).split('\n\n').map((e) => e.trim()).filter(Boolean);
		return { entries, used, limit };
	}
	return { entries: [], used, limit };
}

function MemoryToolView({ args, output, isError, running, marginTop }: { args: Record<string, unknown>; output: string; isError: boolean; running: boolean; marginTop: number }) {
	const target = String(args.target || 'memory');
	const action = String(args.action || 'read');
	const scope = MEMORY_SCOPES[target] || MEMORY_SCOPES.memory;
	const borderColor = isError ? c.error : scope.color;
	const statusIcon = isError ? '✗' : '✓';
	const parsed = parseMemoryOutput(output);

	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={borderColor}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={borderColor}>{scope.icon}</text>
				<text fg={borderColor} attributes={1}>{scope.label}</text>
				<text fg={c.dim}>· {action}</text>
				{running ? <ToolSpinner color={scope.color} /> : <text fg={isError ? c.error : scope.color} paddingRight={1}> {statusIcon}</text>}
			</box>
			<box flexDirection="column" paddingLeft={2} gap={0}>
				{action === 'read' && parsed && parsed.entries.length > 0 ? (
					parsed.entries.slice(0, 8).map((entry, i) => (
						<box key={i} flexDirection="row" gap={1}>
							<text fg={c.dim}>▸</text>
							<text fg={c.text}>{entry.length > 80 ? entry.slice(0, 77) + '...' : entry}</text>
						</box>
					))
				) : action === 'list' && parsed ? (
					<text fg={c.dim}>{parsed.entries.length > 0 ? `${parsed.entries.length} entries` : output}</text>
				) : isError ? (
					<text fg={c.error}>{output}</text>
				) : action === 'add' ? (
					<text fg={c.text}>{args.entry ? String(args.entry).slice(0, 80) : output}</text>
				) : action === 'replace' ? (
					<text fg={c.text}>{args.entry ? String(args.entry).slice(0, 60) : '...'}</text>
				) : action === 'remove' ? (
					<text fg={c.dim}>{args.entry ? String(args.entry).slice(0, 60) : ''}</text>
				) : null}
			</box>
			{parsed && (
				<box flexDirection="row" paddingLeft={1} gap={1}>
					<text fg={c.dim}>{parsed.entries.length} entries · {parsed.used}/{parsed.limit} chars</text>
				</box>
			)}
		</box>
	);
}

const SKILL_COLOR = '#C4A0E0';

const MAX_SEARCH_SOURCES = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function WebSearchToolView(props: {
	args: Record<string, unknown>;
	details: unknown;
	output: string;
	isError: boolean;
	streaming: boolean;
	marginTop: number;
}) {
	const details = isRecord(props.details) ? props.details : {};
	const results = Array.isArray(details.results) ? details.results.filter(isRecord) : [];
	const notes = Array.isArray(details.notes) ? details.notes.filter((note): note is string => typeof note === 'string') : [];
	const provider = typeof details.provider === 'string' ? details.provider : '';
	const elapsed = typeof details.elapsedMs === 'number' ? details.elapsedMs : undefined;
	const query = String(props.args.query ?? '');
	const [expanded, setExpanded] = useState(false);

	const borderColor = props.isError ? c.error : c.info;
	const visible = expanded ? results : results.slice(0, MAX_SEARCH_SOURCES);
	const hidden = Math.max(0, results.length - visible.length);
	const pending = props.streaming && !props.output;

	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={props.marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={borderColor}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={borderColor}>{props.isError ? '!' : '⌕'}</text>
				<text fg={borderColor} attributes={1}>Web search</text>
				<text fg={c.text} overflow="hidden" wrapMode="none" flexShrink={1}>{query ? `"${query}"` : ''}</text>
				<text fg={c.dim}>· {results.length} results</text>
				{props.isError ? <text fg={c.error} paddingRight={1}>✗</text> : props.streaming ? <ToolSpinner color={borderColor} /> : <text fg={c.success} paddingRight={1}>✓</text>}
			</box>

			<box flexDirection="column" paddingLeft={2} gap={0}>
				{pending ? (
					<text fg={c.accent}>searching…</text>
				) : props.isError ? (
					<text fg={c.error}>{props.output || 'Search failed'}</text>
				) : results.length === 0 ? (
					<text fg={c.dim}>{notes.length > 0 ? 'No results after relaxing query constraints' : 'No results'}</text>
				) : (
					visible.map((result, index) => {
						const title = typeof result.title === 'string' ? result.title : '';
						const url = typeof result.url === 'string' ? result.url : '';
						const snippet = typeof result.snippet === 'string' ? result.snippet : '';
						const age = typeof result.publishedAt === 'string' ? result.publishedAt : '';
						return (
							<box key={`${url}-${index}`} flexDirection="column" marginTop={index === 0 ? 0 : 1}>
								<box flexDirection="row" gap={1}>
									<text fg={c.dim}>{index + 1}</text>
									<text fg={c.text} overflow="hidden" wrapMode="none">{title || url}</text>
									{age ? <text fg={c.dim}>· {age}</text> : null}
								</box>
								<box flexDirection="row" paddingLeft={2}>
									<text fg={c.dim} overflow="hidden" wrapMode="none">{url}</text>
								</box>
								{snippet ? (
									<box paddingLeft={2}>
										<text fg={c.dim} wrapMode="none">{snippet}</text>
									</box>
								) : null}
							</box>
						);
					})
				)}
				{hidden > 0 ? (
					<box marginTop={1} onMouseDown={() => setExpanded(true)}>
						<text fg={c.dim}>… {hidden} more sources · click to expand</text>
					</box>
				) : expanded && results.length > MAX_SEARCH_SOURCES ? (
					<box marginTop={1} onMouseDown={() => setExpanded(false)}>
						<text fg={c.dim}>click to collapse</text>
					</box>
				) : null}
				{notes.map((note, index) => (
					<text key={`note-${index}`} fg={c.warn}>Note: {note}</text>
				))}
			</box>

			{(provider || elapsed !== undefined) ? (
				<box flexDirection="row" paddingLeft={1} gap={1}>
					{provider ? <text fg={c.dim}>{provider}</text> : null}
					{provider && elapsed !== undefined ? <text fg={c.dim}>·</text> : null}
					{elapsed !== undefined ? <text fg={c.dim}>{elapsed >= 1000 ? `${(elapsed / 1000).toFixed(1)}s` : `${elapsed}ms`}</text> : null}
				</box>
			) : null}
		</box>
	);
}

/** Dedicated card for the `lsp` tool: grouped diagnostics, clickable locations, diffs. */
function LspToolView(props: {
	args: Record<string, unknown>;
	details: unknown;
	output: string;
	isError: boolean;
	streaming: boolean;
	marginTop: number;
}) {
	const action = String(props.args.action ?? 'lsp');
	const rawFile = typeof props.args.file === 'string' ? props.args.file : '';
	const file = rawFile && isAbsolute(rawFile) ? relative(process.cwd(), rawFile) : rawFile;
	const newName = typeof props.args.new_name === 'string' ? props.args.new_name : '';
	const [expanded, setExpanded] = useState(false);
	const lines = props.output.split('\n').filter((line) => line.length > 0);

	const locationEntries = lines
		.map((line) => {
			const match = /^(.*?):(\d+):(\d+)$/.exec(line);
			return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]) } : null;
		})
		.filter((entry): entry is { file: string; line: number; column: number } => entry !== null);

	const diagnosticEntries = lines
		.map((line) => {
			const match = /^(.*?):(\d+):(\d+)\s+(error|warning|info|hint):\s*(.*)$/i.exec(line);
			return match
				? { file: match[1], line: Number(match[2]), column: Number(match[3]), level: match[4].toLowerCase(), message: match[5] }
				: null;
		})
		.filter((entry): entry is { file: string; line: number; column: number; level: string; message: string } => entry !== null);

	const severityRank: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };
	const sortedDiagnostics = [...diagnosticEntries].sort((a, b) => (
		(severityRank[a.level] ?? 4) - (severityRank[b.level] ?? 4) || a.line - b.line
	));
	const counts = diagnosticEntries.reduce<Record<string, number>>((totals, entry) => {
		totals[entry.level] = (totals[entry.level] ?? 0) + 1;
		return totals;
	}, {});
	const summary = Object.entries(counts).map(([level, count]) => `${count} ${level}${count === 1 ? '' : 's'}`).join(', ');
	const server = props.details && typeof props.details === 'object' && 'server' in props.details && typeof props.details.server === 'string'
		? props.details.server
		: '';

	const looksLikeDiff = /^--- |\n--- |^Index: |\nIndex: /.test(props.output);
	const cleanDiagnostics = action === 'diagnostics' && props.output.trim() === 'No diagnostics.';
	const noResults = props.output.trim() === 'No locations found.' || props.output.trim() === 'No symbols.';

	const copy = (line: string) => {
		try {
			clipboard.writeSync(line);
			showToast(`Copied ${line}`, 'success');
		} catch {
			// Clipboard may be unavailable over SSH.
		}
	};

	if (!props.isError && !props.streaming && (cleanDiagnostics || noResults)) {
		const label = cleanDiagnostics ? 'clean' : 'no results';
		return (
			<InlineTool
				icon="⌕"
				title={`lsp ${action}${file ? ` ${file}` : ''}`}
				titleContent={(
					<box flexDirection="row" gap={1}>
						<text fg={c.info}>⌕ lsp {action}</text>
						{file ? <text fg={c.text}>{file}</text> : null}
						<text fg={cleanDiagnostics ? c.success : c.subtext}>· {label}</text>
					</box>
				)}
				color={c.info}
				marginTop={props.marginTop}
				status="success"
			/>
		);
	}

	const visible = expanded ? lines : lines.slice(0, 12);
	const hidden = Math.max(0, lines.length - visible.length);
	const pending = props.streaming && !props.output;
	const target = file || (rawFile === '*' ? '*' : '');
	const headerMeta = summary || (locationEntries.length > 0 ? `${locationEntries.length} location${locationEntries.length === 1 ? '' : 's'}` : '');

	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={props.marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={props.isError ? c.error : c.info}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={props.isError ? c.error : c.info}>{props.isError ? '!' : '⌕'}</text>
				<text fg={props.isError ? c.error : c.info} attributes={1}>LSP</text>
				<text fg={c.text}>{action}</text>
				{target ? <text fg={c.dim}>· {target}</text> : null}
				{newName ? <text fg={c.warn}>→ {newName}</text> : null}
				{headerMeta ? <text fg={c.dim}>· {headerMeta}</text> : null}
				{props.streaming ? <text fg={c.dim}>· preview</text> : null}
				{props.isError ? <text fg={c.error} paddingRight={1}>✗</text> : props.streaming ? <ToolSpinner color={c.info} /> : <text fg={c.success} paddingRight={1}>✓</text>}
			</box>

			<box flexDirection="column" paddingLeft={2}>
				{pending ? (
					<text fg={c.accent}>querying server…</text>
				) : props.isError ? (
					<text fg={c.error}>{props.output || 'LSP request failed'}</text>
				) : action === 'hover' && props.output ? (
					<markdown
						content={prepareMarkdown(props.output)}
						syntaxStyle={mdStyle}
						conceal={true}
						width="100%"
						tableOptions={{ style: 'grid', borders: true, borderStyle: 'single' }}
					/>
				) : sortedDiagnostics.length > 0 ? (
					<>
						{sortedDiagnostics.slice(0, expanded ? sortedDiagnostics.length : 8).map((entry, index) => {
							const color = entry.level === 'error' ? c.error : entry.level === 'warning' ? c.warn : c.dim;
							return (
								<box key={`lsp-diag-${index}`} onMouseUp={() => copy(`${entry.file}:${entry.line}:${entry.column}`)}>
									<text fg={c.dim}>{entry.file}:{entry.line}:{entry.column}</text>
									<text fg={color}> {entry.level}</text>
									<text fg={c.text}> {entry.message}</text>
								</box>
							);
						})}
						{!expanded && sortedDiagnostics.length > 8 ? (
							<box marginTop={1} onMouseDown={() => setExpanded(true)}>
								<text fg={c.dim}>… {sortedDiagnostics.length - 8} more · click to expand</text>
							</box>
						) : null}
					</>
				) : looksLikeDiff ? (
					<DiffContent text={props.output} filePath={file || undefined} />
				) : locationEntries.length > 0 ? (
					<>
						{groupLocations(locationEntries, expanded ? locationEntries.length : 12).map((group) => (
							<box key={group.file} flexDirection="column">
								<text fg={c.text}>{group.file}</text>
								{group.entries.map((entry, index) => (
									<box key={`lsp-loc-${group.file}-${index}`} paddingLeft={2} onMouseUp={() => copy(`${entry.file}:${entry.line}:${entry.column}`)}>
										<text fg={c.info}>{entry.line}:{entry.column}</text>
									</box>
								))}
							</box>
						))}
						{!expanded && locationEntries.length > 12 ? (
							<box marginTop={1} onMouseDown={() => setExpanded(true)}>
								<text fg={c.dim}>… {locationEntries.length - 12} more locations · click to expand</text>
							</box>
						) : null}
					</>
				) : (
					visible.map((line, index) => (
						<text key={`lsp-${index}`} fg={c.text} wrapMode="none">{line}</text>
					))
				)}
				{hidden > 0 && sortedDiagnostics.length === 0 && locationEntries.length === 0 ? (
					<box marginTop={1} onMouseDown={() => setExpanded(true)}>
						<text fg={c.dim}>… {hidden} more lines · click to expand</text>
					</box>
				) : expanded && lines.length > 12 && sortedDiagnostics.length === 0 && locationEntries.length === 0 ? (
					<box marginTop={1} onMouseDown={() => setExpanded(false)}>
						<text fg={c.dim}>click to collapse</text>
					</box>
				) : null}
			</box>

			{!pending && !props.isError ? (
				<box flexDirection="row" paddingLeft={1} gap={1}>
					{server ? <text fg={c.dim}>{server}</text> : null}
					{server && (summary || locationEntries.length > 0) ? <text fg={c.dim}>·</text> : null}
					{summary ? <text fg={c.dim}>{summary}</text> : null}
					{locationEntries.length > 0 ? <text fg={c.dim}>{locationEntries.length} locations · click to copy</text> : null}
					{looksLikeDiff ? <text fg={c.dim}>click to expand diff</text> : null}
				</box>
			) : null}
		</box>
	);
}

function groupLocations(
	entries: Array<{ file: string; line: number; column: number }>,
	limit: number,
): Array<{ file: string; entries: Array<{ file: string; line: number; column: number }> }> {
	const groups = new Map<string, Array<{ file: string; line: number; column: number }>>();
	for (const entry of entries.slice(0, limit)) {
		const list = groups.get(entry.file) ?? [];
		list.push(entry);
		groups.set(entry.file, list);
	}
	return [...groups.entries()].map(([file, list]) => ({ file, entries: list }));
}

/** Parse find_skills output into a structured list. */
function parseFindSkillsOutput(output: string): { query: string; matches: { name: string; desc: string }[] } {
	if (output.includes('No skills available') || output.includes('Provide a query')) {
		return { query: '', matches: [] };
	}
	const qm = output.match(/query="([^"]*)"/);
	const query = qm?.[1] ?? '';
	const lines = output.split('\n').filter((l) => l.startsWith('- '));
	const matches: { name: string; desc: string }[] = [];
	for (const line of lines) {
		const m = /^- ([^\s—]+)\s*—\s*(.+?)(?:\s*\(score:\s*[\d.]+\))?$/.exec(line.trim());
		if (m) matches.push({ name: m[1], desc: m[2].replace(/\s*\[.*?\]\s*$/, '').trim() });
	}
	return { query, matches };
}

function SkillToolView({ args, output, isError, running, marginTop }: { args: Record<string, unknown>; output: string; isError: boolean; running: boolean; marginTop: number }) {
	const name = String(args.name || '');
	const skillArgs = String(args.args || '');
	const borderColor = isError ? c.error : SKILL_COLOR;
	const statusIcon = isError ? '✗' : '✓';
	const preview = output
		.replace(/<\/?skill_content[^>]*>/g, '')
		.replace(/<\/?skill_files>/g, '')
		.replace(/<[^>]+>/g, '')
		.split('\n')
		.map((l) => l.trim())
		.find((l) => l.length > 0 && !l.startsWith('# Skill:') && !l.startsWith('Base directory')) ?? '';

	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={marginTop}
			gap={0}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={borderColor}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={borderColor}>◇</text>
				<text fg={borderColor} attributes={1}>Skill</text>
				<text fg={c.text}>{name}</text>
				{skillArgs ? <text fg={c.dim}>· {skillArgs}</text> : null}
				{running ? <ToolSpinner color={SKILL_COLOR} /> : <text fg={isError ? c.error : SKILL_COLOR} paddingRight={1}> {statusIcon}</text>}
			</box>
			{isError ? (
				<box flexDirection="column" paddingLeft={2} gap={0}>
					<text fg={c.error}>{output.slice(0, 120)}</text>
				</box>
			) : preview ? (
				<box flexDirection="column" paddingLeft={2} gap={0}>
					<text fg={c.dim}>{preview.slice(0, 100)}</text>
					<text fg={c.dim}>(instructions loaded)</text>
				</box>
			) : (
				<box flexDirection="column" paddingLeft={2} gap={0}>
					<text fg={c.dim}>(instructions loaded)</text>
				</box>
			)}
		</box>
	);
}

function FindSkillsToolView({ args, output, isError, running, marginTop }: { args: Record<string, unknown>; output: string; isError: boolean; running: boolean; marginTop: number }) {
	const { query, matches } = parseFindSkillsOutput(output);
	const borderColor = isError ? c.error : SKILL_COLOR;
	const statusIcon = isError ? '✗' : '✓';
	const noMatches = output.includes('No skills matched');
	const label = query ? `find "${query}"` : (args.all as boolean) ? 'catalog (all)' : 'catalog';

	return (
		<box
			flexDirection="column"
			paddingTop={1}
			paddingBottom={1}
			paddingLeft={2}
			marginTop={marginTop}
			gap={1}
			backgroundColor={c.bgTool}
			border={['left']}
			customBorderChars={SB}
			borderColor={borderColor}
		>
			<box flexDirection="row" paddingLeft={1} gap={1}>
				<text fg={borderColor}>◇</text>
				<text fg={borderColor} attributes={1}>Skills</text>
				<text fg={c.dim}>· {label}</text>
				{running ? <ToolSpinner color={SKILL_COLOR} /> : <text fg={isError ? c.error : SKILL_COLOR} paddingRight={1}> {statusIcon}</text>}
			</box>
			<box flexDirection="column" paddingLeft={2} gap={0}>
				{noMatches ? (
					<text fg={c.dim}>No matching skills</text>
				) : matches.length > 0 ? (
					<>
						{matches.slice(0, 8).map((m, i) => (
							<box key={i} flexDirection="row" gap={1} overflow="hidden">
								<text fg={c.dim} flexShrink={0}>▸</text>
								<text fg={c.text} flexShrink={0}>{m.name}</text>
								<text fg={c.dim} overflow="hidden" wrapMode="none" truncate flexShrink={1}>{m.desc}</text>
							</box>
						))}
						{matches.length > 8 && (
							<text fg={c.dim}>… +{matches.length - 8} more</text>
						)}
					</>
				) : (
					<text fg={c.dim}>{output.slice(0, 120)}</text>
				)}
			</box>
			{matches.length > 0 && (
				<box flexDirection="row" paddingLeft={1} gap={1}>
					<text fg={c.dim}>{matches.length} match{matches.length !== 1 ? 'es' : ''} · load with skill {"<name>"}</text>
				</box>
			)}
		</box>
	);
}


const JOB_OP_LABELS: Record<string, string> = {
	status: 'Job status',
	probe: 'Job status',
	list: 'Background jobs',
	wait: 'Wait for jobs',
	transcript: 'Job transcript',
	send: 'Send to job',
	pause: 'Pause job',
	resume: 'Resume job',
	restart: 'Restart job',
	cancel: 'Cancel job',
};

function shortJobId(id: string): string {
	return id.length > 14 ? `…${id.slice(-8)}` : id;
}

function jobElapsed(job: Record<string, unknown>): string | null {
	const queuedAt = typeof job.queuedAt === 'number' ? job.queuedAt : undefined;
	const finishedAt = typeof job.finishedAt === 'number' ? job.finishedAt : undefined;
	if (queuedAt == null) return null;
	return `${(((finishedAt ?? Date.now()) - queuedAt) / 1000).toFixed(1)}s`;
}

function jobStateColor(state: string): string {
	if (state === 'running') return c.accent;
	if (state === 'completed') return c.success;
	if (state === 'failed') return c.error;
	if (state === 'paused' || state === 'queued') return c.warn;
	return c.subtext;
}

function jobRow(job: Record<string, unknown>): { id: string; agent: string; state: string; elapsed: string | null; description: string } {
	return {
		id: typeof job.id === 'string' ? job.id : '',
		agent: typeof job.agent === 'string' ? job.agent : 'job',
		state: typeof job.state === 'string' ? job.state : 'unknown',
		elapsed: jobElapsed(job),
		description: typeof job.description === 'string' ? job.description : '',
	};
}

function JobToolView({ args, details, output, isError, streaming, marginTop }: {
	args: Record<string, unknown>;
	details?: Record<string, unknown>;
	output: string;
	isError: boolean;
	streaming: boolean;
	marginTop: number;
}) {
	const op = typeof args.op === 'string' ? args.op : 'status';
	const jobIcon = iconForJob();
	const job = details && isRecord(details.job) ? details.job : undefined;
	const listed = details && Array.isArray(details.jobs) ? details.jobs.filter(isRecord) : [];
	const row = job ? jobRow(job) : undefined;
	const argId = typeof args.id === 'string' ? args.id : '';
	const id = row?.id || argId;
	const header = JOB_OP_LABELS[op] ?? `Job ${op}`;
	const statusColor = isError ? c.error : c.success;
	const statusMark = isError ? '✗' : '✓';
	const lines = output ? output.split('\n').filter((line) => line.trim().length > 0) : [];
	const firstLine = lines[0] ? lines[0].split(id).join(shortJobId(id)) : '';
	const generation = job && typeof job.generation === 'number' ? job.generation : 0;
	const retries = job && typeof job.retryAttempts === 'number' ? job.retryAttempts : 0;
	const error = job && typeof job.error === 'string' ? job.error : '';

	if (listed.length > 0) {
		return (
			<box flexDirection="column" marginTop={marginTop} gap={0}>
				<box flexDirection="row" paddingLeft={3} overflow="hidden">
					<text fg={jobIcon.color} flexShrink={0}>{jobIcon.glyph} </text>
					<text fg={c.tool} attributes={1} flexShrink={0}>{header}</text>
					<text fg={c.subtext} flexShrink={0}> · <span fg={c.text}>{listed.length}</span> job{listed.length === 1 ? '' : 's'}</text>
					{streaming ? <ToolSpinner color={statusColor} /> : <text fg={statusColor} flexShrink={0} paddingRight={1}> {statusMark}</text>}
				</box>
				{listed.slice(0, 8).map((entry, index) => {
					const item = jobRow(entry);
					return (
						<box key={`${item.id}-${index}`} flexDirection="row" paddingLeft={5} overflow="hidden">
							<text fg={c.subtext} flexShrink={0}>{shortJobId(item.id)}</text>
							<text fg={c.subtext} flexShrink={0}> · <span fg={c.purple}>{item.agent}</span> · </text>
							<text fg={jobStateColor(item.state)} flexShrink={0}>{item.state}</text>
							{item.elapsed ? <text fg={c.subtext} flexShrink={0}> · {item.elapsed}</text> : null}
							<text fg={c.text} wrapMode="none" truncate flexShrink={1}> · {item.description}</text>
						</box>
					);
				})}
			</box>
		);
	}

	const primary = row
		? (error || row.description || shortJobId(row.id))
		: (firstLine || shortJobId(id) || (streaming ? 'Working...' : 'No output'));

	return (
		<box flexDirection="row" marginTop={marginTop} paddingLeft={3} overflow="hidden">
			<text fg={jobIcon.color} flexShrink={0}>{jobIcon.glyph} </text>
			<text fg={c.tool} attributes={1} flexShrink={0}>{header}</text>
			<text fg={isError || error ? c.error : c.text} wrapMode="none" truncate flexShrink={1}> · {primary}</text>
			{row ? (
				<>
					<text fg={c.subtext} flexShrink={0}> · <span fg={c.purple}>{row.agent}</span> · </text>
					<text fg={jobStateColor(row.state)} flexShrink={0}>{row.state}</text>
					{row.elapsed ? <text fg={c.subtext} flexShrink={0}> · {row.elapsed}</text> : null}
					{generation > 0 ? <text fg={c.subtext} flexShrink={0}> · gen {generation}</text> : null}
					{retries > 0 ? <text fg={c.warn} flexShrink={0}> · retries {retries}</text> : null}
				</>
			) : null}
			{streaming ? <ToolSpinner color={statusColor} /> : <text fg={statusColor} flexShrink={0} paddingRight={1}> {statusMark}</text>}
		</box>
	);
}

export function renderMessageView({
	width = 80,
	expanded = false,
	toggleExpanded,
	hovered = false,
	onHoverChange,
	msg,
	showThinking = true,
	isFirst = false,
	isRevertPoint = false,
	onMessageClick,
	onTaskClick,
}: {
	width?: number;
	expanded?: boolean;
	toggleExpanded?: () => void;
	hovered?: boolean;
	onHoverChange?: (hovered: boolean) => void;
	msg: ChatMessage;
	showThinking?: boolean;
	isFirst?: boolean;
	isRevertPoint?: boolean;
	onMessageClick?: (msg: ChatMessage) => void;
	onTaskClick?: (childSessionId: string) => void;
}) {
	const mt = isFirst ? 0 : 1;
	const bodyWidth = Math.max(8, width - 16);

	if (msg.role === 'user') {
		const completion = backgroundCompletion(msg.metadata?.backgroundCompletion);
		if (completion) {
			const visual = toolIcon('job');
			const stateColor = completion.state === 'completed' ? c.success : completion.state === 'failed' ? c.error : c.dim;
			return (
				<box flexDirection="row" marginTop={mt} paddingLeft={2} gap={1} overflow="hidden">
					<text fg={visual.color} flexShrink={0}>{visual.glyph}</text>
					<text fg={stateColor} attributes={1} flexShrink={0}>{backgroundCompletionTitle(completion)}</text>
					<text fg={c.subtext} flexShrink={0}>· <span fg={c.purple}>{completion.producer}</span> · {completion.jobId}</text>
					{completion.elapsed ? <text fg={c.subtext} flexShrink={0}>· {completion.elapsed}</text> : null}
				</box>
			);
		}
	}

	if (msg.role === 'user' && msg.hiddenSystem) {
		const [header, ...rest] = msg.content.split('\n');
		return (
			<box
				flexDirection="column"
				marginTop={mt}
				backgroundColor={c.bgTool}
				border={['left']}
				customBorderChars={SB}
				borderColor={c.info}
				paddingLeft={2}
				paddingRight={1}
			>
				<box flexDirection="row" gap={1}>
					<text fg={c.info}>{'⌁'} LSP</text>
					<text fg={c.dim}>late diagnostics</text>
					<text fg={c.dim}>· {new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text>
				</box>
				<text fg={c.dim}>{header.replace(/^LSP diagnostics for /, '')}</text>
				{rest.length > 0 && <TruncatedContent width={bodyWidth} text={rest.join('\n')} maxLines={4} />}
			</box>
		);
	}

	if (msg.role === 'user') {
		return (
			<box
				flexDirection="column"
				marginTop={mt}
				backgroundColor={c.bg}
				border={['left']}
				customBorderChars={SB}
				borderColor={isRevertPoint ? c.warn : c.user}
				paddingLeft={2}
				paddingRight={1}
				onMouseUp={onMessageClick ? () => onMessageClick(msg) : undefined}
			>
				<text fg={c.user} attributes={1} height={1}>
					You
				</text>
				{!expanded && typeof msg.metadata?.pastePreview === 'string' ? (
					<box onMouseUp={event => { event.stopPropagation(); toggleExpanded?.(); }}>
						<text fg={c.subtext}>{msg.metadata.pastePreview} · expand</text>
					</box>
				) : (
					<box>
						<text fg={c.text} attributes={1} maxHeight={expanded ? undefined : 10}>{msg.content}</text>
						{expanded && <text fg={c.dim} onMouseUp={event => { event.stopPropagation(); toggleExpanded?.(); }}>collapse</text>}
					</box>
				)}
				{msg.attachments && msg.attachments.length > 0 && (
					<box flexDirection="row" flexWrap="wrap" gap={1} marginTop={0}>
						{msg.attachments.map((att: PromptAttachment, i: number) => {
							const metadata = formatAttachmentMetadata(att);
							return (
								<box key={`${att.filename}-${i}`} flexDirection="row" gap={0}>
									<text fg={att.badge.color} attributes={1}>{formatAttachmentBadge(att, { includeFilename: false })}</text>
									<text fg={c.dim}> {att.filename}{metadata ? ` · ${metadata}` : ''}</text>
								</box>
							);
						})}
					</box>
				)}
				{isRevertPoint && (
					<box flexDirection="row" marginTop={1} gap={1}>
						<text fg={c.warn} height={1}>
							⎌
						</text>
						<text fg={c.dim} height={1}>
							Messages after this point were reverted
						</text>
					</box>
				)}
			</box>
		);
	}

	if (msg.role === 'assistant') {
		// Build turn footer: agent · model · duration · status
		const agentName = msg.agent || 'build';
		const showFooter = !msg.streaming && msg.turnStatus != null;
		const outcomeStatus = msg.turnStatus === 'error' || msg.turnStatus === 'interrupted'
			? msg.turnStatus
			: undefined;
		const durationStr =
			msg.turnDurationMs && msg.turnDurationMs > 1000
				? `${(msg.turnDurationMs / 1000).toFixed(1)}s`
				: msg.turnDurationMs
					? `${msg.turnDurationMs}ms`
					: null;
		const footerTokens = msg.turnTotals ?? msg.turnTokens;
		const hasFooterTokens = footerTokens != null && (
			footerTokens.input > 0
			|| footerTokens.output > 0
			|| (footerTokens.cacheRead ?? 0) > 0
			|| (footerTokens.cacheWrite ?? 0) > 0
		);

		return (
			<box flexDirection="column" marginTop={mt}>
				{msg.blocks && msg.blocks.length === 0 && msg.streaming ? (
					<text fg={c.dim} paddingLeft={2}>
						(streaming...)
					</text>
				) : null}
				{msg.blocks ? (
					<box flexDirection="column" paddingLeft={3}>
						{(() => {
							const thinkBlocks = msg.blocks.filter(
								(b): b is { type: 'thinking'; content: string } => b.type === 'thinking',
							);
							const textBlocks = msg.blocks.filter(
								(b): b is { type: 'text'; content: string } => b.type === 'text',
							);
							const mdContent = textBlocks.map((b) => b.content).join('\n');
							const hasThinking = showThinking && thinkBlocks.length > 0;
							return (
								<>
									{hasThinking &&
										thinkBlocks.map((block, i) => (
											<code
												key={`think-${i}`}
												filetype="markdown"
												drawUnstyledText={false}
												streaming={!!msg.streaming}
												syntaxStyle={mdStyleMuted}
												content={prepareMarkdown(block.content)}
												conceal={true}
												fg={c.dim}
												marginTop={i === 0 ? 0 : 1}
											/>
										))}
									{mdContent ? (
										<markdown
											content={prepareMarkdown(mdContent)}
											syntaxStyle={mdStyle}
											streaming={!!msg.streaming}
											internalBlockMode="top-level"
											conceal={true}
											width="100%"
											fg={c.text}
											bg={c.bg}
											tableOptions={{ style: 'grid', borders: true, borderStyle: 'single' }}
											marginTop={hasThinking ? 1 : 0}
										/>
									) : null}
								</>
							);
						})()}
					</box>
				) : msg.content ? (
					<text fg={c.text} paddingLeft={3}>
						{msg.content}
					</text>
				) : null}
			{outcomeStatus && (() => {
				const isError = outcomeStatus === 'error';
				const color = isError ? c.error : c.warn;
				return (
					<box
						flexDirection="column"
						marginTop={1}
						paddingLeft={2}
						paddingRight={2}
						paddingTop={1}
						paddingBottom={1}
						backgroundColor={c.bgTool}
						border={['left']}
						customBorderChars={SB}
						borderColor={color}
					>
						<box flexDirection="row" gap={1}>
							<text fg={color} flexShrink={0}>{isError ? '✖' : '⊘'}</text>
							<text fg={color} attributes={1}>{isError ? 'Request failed' : 'Interrupted'}</text>
						</box>
						{msg.turnReason ? <text fg={c.text} wrapMode="char">{msg.turnReason}</text> : null}
					</box>
				);
			})()}
			{showFooter && (
				<box flexDirection="column" paddingLeft={3} marginTop={1}>
					<box flexDirection="row" gap={1}>
						<text fg={c.accent}>▣</text>
						<text fg={c.text}>{agentName}</text>
						{msg.model && <text fg={c.dim}>· <span fg={c.blue}>{msg.model}</span></text>}
						{durationStr && <text fg={c.dim}>· <span fg={c.text}>{durationStr}</span></text>}
						{hasFooterTokens && <text fg={c.dim}>· {usageSpans(footerTokens!)}</text>}
						{msg.turnStatus === 'completed' && (
							<text fg={c.success}>· done</text>
						)}
					</box>
				</box>
			)}
			</box>
		);
	}

	if (msg.role === 'tool') {
		const raw = msg.meta || '';
		const tName = msg.toolName || (raw.includes('(') ? raw.split('(')[0] : raw);
		const rawArgs = raw.includes('(') ? raw.slice(raw.indexOf('(') + 1, raw.lastIndexOf(')')) : '';

		let argsObj: Record<string, unknown> = msg.toolArguments || {};
		let argsStr = rawArgs;
		if (!msg.toolArguments) {
			try {
				const parsed = JSON.parse(rawArgs);
				if (typeof parsed === 'object' && parsed !== null) argsObj = parsed;
			} catch {
				if (argsStr === 'undefined') argsStr = '';
			}
		}
		if (Object.keys(argsObj).length > 0) {
			argsStr = Object.values(argsObj)
				.filter((value) => value !== undefined && value !== 'undefined')
				.map(String)
				.join(' ');
		}

		const output = stripAnsi(msg.content || '');
		const isReadingTool = ['read', 'glob', 'grep'].includes(tName);
		const toolError = msg.toolError === true;

		if (toolError && formatValidationError(output)) {
			return <ValidationErrorTool toolName={tName || 'tool'} output={output} marginTop={mt} />;
		}

		if (tName === 'todo' && msg.todoState) {
			return <TodoToolView state={msg.todoState} running={msg.streaming === true} marginTop={mt} />;
		}
		if (tName === 'ask' && normalizeAskResults(msg.toolDetails).length > 0) {
			return <AskToolView details={msg.toolDetails!} marginTop={mt} />;
		}
		if (tName === 'memory') {
			return <MemoryToolView args={argsObj} output={output} isError={toolError} running={msg.streaming === true} marginTop={mt} />;
		}
		if (tName === 'skill') {
			return <SkillToolView args={argsObj} output={output} isError={toolError} running={msg.streaming === true} marginTop={mt} />;
		}
		if (tName === 'find_skills') {
			return <FindSkillsToolView args={argsObj} output={output} isError={toolError} running={msg.streaming === true} marginTop={mt} />;
		}

		// Reading tools: inline indicator only
		if (isReadingTool) {
			const visual = toolIcon(tName);
			const readColor = toolError ? c.error : visual.color;
			const icon = visual.glyph;
			if (tName === 'read') {
				const filePath = String(argsObj.path || argsObj.file_path || argsStr.split(' ')[0] || '');
				const offset = argsObj.offset as number | undefined;
				const limit = argsObj.limit as number | undefined;
				let range: string | undefined;
				if (offset && limit) range = `${filePath}:${offset}-${offset + limit - 1} (${limit} lines)`;
				else if (offset) range = `${filePath}:${offset}`;
				else if (limit) range = `${filePath} (${limit} lines)`;
				return (
					<InlineTool
						icon={icon}
						title={`Read ${filePath}`}
						titleContent={<ToolTitleRow icon={icon} toolName={'Read'} toolColor={readColor} fileName={filePath} />}
						color={c.warn}
						titleColor={readColor}
						marginTop={mt}
						status={toolError ? 'error' : 'success'} running={msg.streaming === true}
						meta={range ? `${offset || 1}-${offset ? (offset + (limit || 1) - 1) : (limit || '?')}` : undefined}
					/>
				);
			}
			const pattern = String(argsObj.pattern || argsStr.split(' ')[0] || '');
			const dir = String(argsObj.path || argsObj.dir || '');
			const title = tName === 'glob' ? 'Glob' : 'Grep';
			return (
				<InlineTool icon={icon} title={title} color={readColor} marginTop={mt}
					titleContent={<text wrapMode="none" truncate flexShrink={1} fg={readColor}>
						{icon} {title} <span fg={c.warn}>{pattern}</span>
						{dir && <><span fg={c.subtext}> in </span><span fg={c.text}>{dir}</span></>}
					</text>}
					status={toolError ? 'error' : 'success'} running={msg.streaming === true}
				/>
			);
		}

		if (tName === 'task') {
			const subagentType = (argsObj as any)?.agent || (argsObj as any)?.subagent_type || 'subagent';
			const description = (argsObj as any)?.description || '';
			const title = `@${subagentType} ${description}`.slice(0, 60);
			const taskVisual = toolIcon('task');
			const statusColor = toolError ? c.error : c.success;
			const borderColor = toolError ? c.error : taskVisual.color;
			const childSessionId = msg.childSessionId;
			const isBackground = msg.background === true;
			const clickable = !!(childSessionId && onTaskClick);
			const isRunningInBackground = isBackground && !output;
			const jobs = Array.isArray(msg.toolDetails?.jobs) ? msg.toolDetails.jobs.filter((id): id is string => typeof id === 'string') : [];
			const progress = jobs.length ? <JobProgress ids={jobs} /> : null;

			if (!output) {
				return (
					<box
						flexDirection="column"
						paddingTop={1}
						paddingBottom={1}
						paddingLeft={2}
						marginTop={mt}
						gap={1}
						backgroundColor={c.bgTool}
						border={['left']}
						customBorderChars={SB}
						borderColor={borderColor}
						{...(clickable ? { onMouseUp: () => onTaskClick!(childSessionId!) } : {})}
					>
						<box flexDirection="row" gap={1} paddingLeft={1}>
							<text fg={borderColor} flexShrink={0}>{toolError ? '!' : taskVisual.glyph}</text>
							<text fg={c.dim} wrapMode="none" truncate flexShrink={1}>{title}</text>
							<ToolSpinner color={c.accent} />
							{isRunningInBackground ? (
								<text fg={c.accent}>(running in background...)</text>
							) : (
								<text fg={c.accent}>(running...)</text>
							)}
						</box>
						{progress}
						{clickable && (
							<box paddingLeft={2}>
								<text fg={c.dim}>{isBackground ? 'click to open · bg' : 'click to open'}</text>
							</box>
						)}
					</box>
				);
			}

			return (
				<box
					flexDirection="column"
					paddingTop={1}
					paddingBottom={1}
					paddingLeft={2}
					marginTop={mt}
					gap={1}
					backgroundColor={c.bgTool}
					border={['left']}
					customBorderChars={SB}
					borderColor={borderColor}
					{...(clickable ? { onMouseUp: () => onTaskClick!(childSessionId!) } : {})}
				>
					<box flexDirection="row" gap={1} paddingLeft={1}>
						<text fg={borderColor} flexShrink={0}>{toolError ? '!' : '◆'}</text>
						<text fg={c.dim} wrapMode="none" truncate flexShrink={1}>{title}</text>
						<text fg={statusColor} flexShrink={0} wrapMode="none">{toolError ? '(failed)' : isBackground ? '(background)' : '(done)'}</text>
						{clickable && <text fg={c.accent}>· click to open</text>}
					</box>
					{progress}
					<box paddingLeft={2}>
						<markdown
							content={prepareMarkdown(output)}
							syntaxStyle={mdStyle}
							conceal={true}
							width="100%"
							tableOptions={{ style: 'grid', borders: true, borderStyle: 'single' }}
						/>
					</box>
				</box>
			);
		}

		if (tName === 'bash' || tName === 'shell') {
			const command = String(argsObj.command || argsStr);
			const preview = commandPreview(command.replace(/\s*\r?\n\s*/g, ' '), bodyWidth);
			// Let table rows wrap once before clipping exceptionally long lines.
			const tail = outputPreview(output, bodyWidth * 2, MAX_SHELL_LINES, true);
			const commandClipped = preview !== command;
			const canExpand = commandClipped || tail.overflow;
			const earlierLines = tail.hidden
				? `(${tail.hidden} earlier ${tail.hidden === 1 ? 'line' : 'lines'})`
				: null;
			const description = (argsObj as any)?.description;
			const exitCode = msg.exitCode ?? null;
			const exitColor = exitCode === 0 && !toolError ? c.success : c.error;
			const shellVisual = toolIcon('bash');
			const shellColor = toolError ? c.error : shellVisual.color;
			const wallTimeMs = msg.wallTimeMs;
			const timeoutMs = msg.timeoutMs;
			const wallStr = wallTimeMs != null ? (wallTimeMs >= 1000 ? `${(wallTimeMs / 1000).toFixed(2)}s` : `${wallTimeMs}ms`) : null;
			const timeoutStr = timeoutMs != null ? `${Math.round(timeoutMs / 1000)}s` : null;

			return (
				<box
					flexDirection="column"
					width="100%"
					minWidth={0}
					overflow="hidden"
					paddingY={1}
					paddingX={2}
					marginTop={mt}
					gap={1}
					backgroundColor={hovered ? c.bgToolHover : c.bgTool}
					border={['left']}
					customBorderChars={SB}
					borderColor={shellColor}
					onMouseOver={canExpand ? () => onHoverChange?.(true) : undefined}
					onMouseOut={() => onHoverChange?.(false)}
					onMouseUp={canExpand ? event => {
						// OpenTUI also marks plain clicks on selectable text as dragging until release.
						if (event.button !== 0 || event.target?.ctx.getSelection()?.getSelectedText()) return;
						toggleExpanded?.();
					} : undefined}
				>
					<box flexDirection="row" gap={1} overflow="hidden">
						<text fg={shellColor} flexShrink={0}>{shellVisual.glyph} Bash</text>
						<text fg={c.subtext} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
							{description ? '· ' + description : ''}
						</text>
						{exitCode !== null && <text fg={exitColor} flexShrink={0} wrapMode="none" paddingRight={1}>{exitCode === 0 && !toolError ? '✓' : '✗'} Exit {exitCode}</text>}
						{exitCode === null && toolError && <text fg={c.error} flexShrink={0} wrapMode="none" paddingRight={1}>✗ Failed</text>}
						{exitCode === null && !toolError && msg.streaming && <ToolSpinner color={shellColor} />}
					</box>
					<box flexDirection="row" maxHeight={expanded ? undefined : 2} overflow="hidden">
						<text fg={shellColor} flexShrink={0}>$ </text>
						{commandClipped
							? <text fg={c.text} wrapMode="char" flexShrink={1} minWidth={0} selectable>{expanded ? command : preview}</text>
							: <code content={command} wrapMode="char" syntaxStyle={mdStyle} filetype="bash" streaming={!msg.toolArgumentsComplete} conceal={true} drawUnstyledText={!!msg.toolArgumentsComplete} flexShrink={1} minWidth={0} selectable />}
					</box>
					{!expanded && earlierLines && (
						<text fg={c.accent} selectable={false}>{earlierLines}</text>
					)}
					{output ? (
						<text fg={toolError ? c.error : c.text} width="100%" minWidth={0} wrapMode="char" selectable>
							{expanded ? output : tail.text}
						</text>
					) : (
						<text fg={toolError ? c.error : c.subtext}>
							{toolError ? 'Command failed with no output' : msg.streaming ? 'Running...' : 'No output'}
						</text>
					)}
					{canExpand && (
						<text fg={c.accent} selectable={false} wrapMode="none" truncate>
							{expanded ? 'collapse' : 'expand'}
						</text>
					)}
					{(wallStr || timeoutStr) && (
						<text fg={c.subtext} wrapMode="word">
							{[wallStr && 'Wall: ' + wallStr, timeoutStr && 'Timeout: ' + timeoutStr].filter(Boolean).join(' | ')}
						</text>
					)}
				</box>
			);
		}

		if (tName === 'write') {
			const path = typeof argsObj.path === 'string' ? argsObj.path : '';
			const liveContent = typeof argsObj.content === 'string' ? argsObj.content : '';
			const fileName = path ? basename(path) : '';
			const dirPath = path && path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
			const writeVisual = toolIcon('write');
			const writeColor = toolError ? c.error : writeVisual.color;
			const ft = path ? filetype(path) : undefined;
			return (
				<box
					flexDirection="column"
					paddingY={1}
					paddingLeft={2}
					marginTop={mt}
					gap={1}
					backgroundColor={c.bgTool}
					border={['left']}
					customBorderChars={SB}
					borderColor={writeColor}
				>
					<box flexDirection="row" gap={0} overflow="hidden">
						<text fg={writeColor} flexShrink={0}>{writeVisual.glyph} {toolError ? 'Write failed' : 'Write'}</text>
						{fileName ? <text fg={c.text} wrapMode="none" truncate flexShrink={1}> {getFileIcon(fileName)} {fileName}</text> : <text fg={c.dim} flexShrink={0}> ...</text>}
						{toolError ? <text fg={writeColor} flexShrink={0} paddingRight={1}> ✗</text> : msg.streaming ? <ToolSpinner leading color={writeColor} /> : <text fg={writeColor} flexShrink={0} paddingRight={1}> ✓</text>}
					</box>
					<box flexDirection="column" paddingLeft={1}>
						{dirPath ? <text fg={c.dim}>{dirPath}</text> : null}
						{msg.streaming ? (
							liveContent ? (
								<code
									content={liveContent}
									syntaxStyle={mdStyle}
									{...(ft ? { filetype: ft } : {})}
									streaming={!msg.toolArgumentsComplete}
									conceal={true}
									drawUnstyledText={false}
									maxHeight={12}
								/>
							) : <text fg={c.dim}>Receiving file content...</text>
						) : toolError && output ? (
							<TruncatedContent width={bodyWidth} text={output} maxLines={MAX_GENERIC_LINES} color={c.error} />
						) : output ? (
							<DiffContent text={output} filePath={path} />
						) : (
							<text fg={toolError ? c.error : c.dim}>{toolError ? 'Write failed with no output' : 'File written'}</text>
						)}
					</box>
				</box>
			);
		}

		if (tName === 'edit') {
			const path = typeof argsObj.path === 'string' ? argsObj.path : '';
			const oldString = typeof argsObj.oldString === 'string' ? argsObj.oldString : '';
			const newString = typeof argsObj.newString === 'string' ? argsObj.newString : '';
			const fileName = path ? basename(path) : '';
			const dirPath = path && path.includes('/') ? path.split('/').slice(0, -1).join('/') : '';
			const editVisual = toolIcon('edit');
			const editColor = toolError ? c.error : editVisual.color;
			const ft = path ? filetype(path) : undefined;
			return (
				<box
					flexDirection="column"
					paddingLeft={2}
					paddingY={1}
					marginTop={mt}
					gap={1}
					backgroundColor={c.bgTool}
					border={['left']}
					customBorderChars={SB}
					borderColor={editColor}
				>
					<box flexDirection="row" gap={0} overflow="hidden">
						<text height={1} fg={editColor} flexShrink={0}>{editVisual.glyph} {toolError ? 'Edit failed' : 'Edit'}</text>
						{fileName ? <text fg={c.text} wrapMode="none" truncate flexShrink={1}> {getFileIcon(fileName)} {fileName}</text> : <text fg={c.dim} flexShrink={0}> ...</text>}
						{dirPath ? <text fg={c.dim} wrapMode="none" truncate flexShrink={1}> {dirPath}</text> : null}
						{toolError ? <text fg={editColor} flexShrink={0} paddingRight={1}> ✗</text> : msg.streaming ? <ToolSpinner leading color={editColor} /> : <text fg={editColor} flexShrink={0} paddingRight={1}> ✓</text>}
					</box>
					{msg.streaming ? (
						<box flexDirection="column" paddingLeft={1} gap={1}>
							{oldString ? (
								<box flexDirection="column">
									<text fg={c.dim}>Match</text>
									<code content={oldString} syntaxStyle={mdStyle} {...(ft ? { filetype: ft } : {})} streaming={!msg.toolArgumentsComplete} conceal={true} drawUnstyledText={false} maxHeight={8} />
								</box>
							) : null}
							{newString ? (
								<box flexDirection="column">
									<text fg={c.dim}>Replacement</text>
									<code content={newString} syntaxStyle={mdStyle} {...(ft ? { filetype: ft } : {})} streaming={!msg.toolArgumentsComplete} conceal={true} drawUnstyledText={false} maxHeight={8} />
								</box>
							) : null}
							{!oldString && !newString ? <text fg={c.dim}>Receiving edit...</text> : null}
						</box>
					) : toolError && output ? (
						<TruncatedContent width={bodyWidth} text={output} maxLines={MAX_GENERIC_LINES} color={c.error} />
					) : output ? (
						<DiffContent text={output} filePath={path} />
					) : (
						<text fg={toolError ? c.error : c.dim} paddingLeft={1}>{toolError ? 'Edit failed with no output' : 'Edit applied'}</text>
					)}
				</box>
			);
		}

		if (tName === 'job') {
			return (
				<JobToolView
					args={argsObj}
					details={msg.toolDetails}
					output={output}
					isError={toolError}
					streaming={msg.streaming === true}
					marginTop={mt}
				/>
			);
		}

		if (tName === 'lsp') {
			return (
				<LspToolView
					args={argsObj}
					details={msg.toolDetails}
					output={output}
					isError={toolError}
					streaming={msg.streaming === true}
					marginTop={mt}
				/>
			);
		}

		if (tName === 'web_search') {
			return (
				<WebSearchToolView
					args={argsObj}
					details={msg.toolDetails}
					output={output}
					isError={toolError}
					streaming={msg.streaming === true}
					marginTop={mt}
				/>
			);
		}

		if (tName === 'web_fetch') {
			const url = argsObj.url || argsStr;
			const displayTitle = toolError ? (url ? `Fetch failed: ${url}` : 'Fetch failed') : url ? `Fetch ${url}` : 'Fetch';
			const fetchVisual = toolIcon('web_fetch');
			const fetchColor = toolError ? c.error : fetchVisual.color;
			if (!output) return <InlineTool icon={toolError ? '!' : fetchVisual.glyph} title={displayTitle} color={fetchColor} titleColor={fetchColor} marginTop={mt} status={toolError ? 'error' : msg.streaming ? undefined : 'success'} running={msg.streaming === true} />;
			return (
				<BlockTool title={displayTitle} titleColor={fetchColor} borderColor={fetchColor} marginTop={mt} status={toolError ? 'error' : 'success'} running={msg.streaming === true}>
					<TruncatedContent width={bodyWidth} text={output} maxLines={MAX_GENERIC_LINES} color={toolError ? c.error : undefined} />
				</BlockTool>
			);
		}

		const genericVisual = toolIcon(tName);
		const genericColor = toolError ? c.error : genericVisual.color;
		const genericGlyph = genericVisual.glyph;
		if (!output) return (
			<InlineTool
				icon={toolError ? '!' : genericGlyph}
				title={toolError ? `${raw} failed` : raw}
				titleContent={
					<box flexDirection="row" gap={0}>
						<text fg={genericColor} flexShrink={0}>{genericGlyph} {tName}</text>
						{argsStr ? <text fg={c.text} wrapMode="none" truncate flexShrink={1}> {argsStr}</text> : null}
						{toolError ? <text fg={c.error} flexShrink={0}> failed</text> : null}
					</box>
				}
				color={genericColor}
				marginTop={mt}
				status={toolError ? 'error' : 'success'} running={msg.streaming === true}
			/>
		);
		const displayTitle = toolError ? `${argsStr ? `${tName} ${argsStr}` : tName} failed` : argsStr ? `${tName} ${argsStr}` : tName;
		return (
			<BlockTool
				title={displayTitle}
				titleContent={
					<box flexDirection="row" gap={0}>
						<text fg={genericColor} flexShrink={0}>{genericGlyph} {tName}</text>
						{argsStr ? <text fg={c.text} wrapMode="none" truncate flexShrink={1}> {argsStr}</text> : null}
						{toolError ? <text fg={c.error} flexShrink={0}> failed</text> : null}
					</box>
				}
				titleColor={genericColor}
				borderColor={genericColor}
				marginTop={mt}
				status={toolError ? 'error' : 'success'} running={msg.streaming === true}
			>
				<TruncatedContent width={bodyWidth} text={output} maxLines={MAX_GENERIC_LINES} color={toolError ? c.error : undefined} />
			</BlockTool>
		);
	}

	return (
		<box paddingLeft={2} border={['left']} customBorderChars={SB} borderColor={c.error} marginTop={mt}>
			<text fg={c.error}>
				<strong>Error:</strong> {msg.content}
			</text>
		</box>
	);
}


/** Memoized so streaming deltas only re-render the message that changed. */
export const MessageView = memo(function MessageView(props: Parameters<typeof renderMessageView>[0]) {
	const [expanded, setExpanded] = useState(false);
	const [hovered, setHovered] = useState(false);
	return renderMessageView({
		...props,
		expanded,
		toggleExpanded: () => setExpanded(value => !value),
		hovered,
		onHoverChange: setHovered,
	});
});
