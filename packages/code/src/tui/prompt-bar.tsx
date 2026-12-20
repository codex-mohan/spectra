import { expandPastes, pasteLabel } from './utils/overflow.js';
import type { TurnMeter } from '../services/turn-meter.js';
import { useActivityClock } from './hooks/use-activity-clock.js';
import type { TurnUsage } from './utils/turn-usage.js';
import { memo, useRef, useEffect, useState, useCallback } from 'react';
import { SyntaxStyle } from '@opentui/core';
import type { FileContent } from '@mohanscodex/spectra-ai';
import { c, promptSyntaxStyle } from './theme.js';
import { titlecase } from './utils.js';
import { formatAttachmentBadge, formatAttachmentMetadata, getFileVisual } from './utils/file-visuals.js';
import { readLocalAttachment, readClipboardAttachment, readPastedBytesAttachment, resolvePastedFilePath } from './utils/local-attachment.js';
import { resolvePromptBarWidths } from './prompt-layout.js';

const COMPACT_THRESHOLD = 250;
const ATTACHMENT_EXTMARK_TYPE = 'prompt-attachment';

export interface PromptAttachment extends FileContent {
	badge: { icon: string; label: string; color: string };
}

export interface PromptSubmitPayload {
	containsPaste?: boolean;
	pastePreview?: string;
	text: string;
	attachments: PromptAttachment[];
}

export interface AttachmentInsertOptions {
	replaceRange?: { start: number; end: number };
}

export interface PromptBarRef {
	readDraft(): string;
	restoreDraft(text: string): void;
	addAttachment(file: FileContent, options?: AttachmentInsertOptions): void;
	getAttachments(): PromptAttachment[];
	clearAttachments(): void;
	setText(text: string, cursorOffset?: number): void;
}

export interface PromptBarProps {
	isLoading: boolean;
	inputKey: string | number;
	placeholder: string;
	onSubmit: (payload: PromptSubmitPayload) => void;
	hasModel: boolean;
	agent: string;
	model: string;
	provider: string;
	thinkingEffort?: string;
	initialValue?: string;
	width?: number | 'auto';
	termHeight?: number;
	elapsedMs?: number | null;
	tokenUsage?: TurnUsage;
	meter?: TurnMeter;
	focused?: boolean;
	/** Left strip color for the active agent. */
	accentColor?: string;
	onTextChange?: (text: string, cursor: number) => void;
	/** Return true to consume the submit (e.g. complete an inline mention) without sending. */
	onSubmitIntercept?: (text: string) => boolean;
	onGetTextarea?: (ref: unknown) => void;
	onPositionChange?: (pos: { top: number; left: number; width: number }) => void;
	onGetPromptBar?: (ref: PromptBarRef) => void;
}

type PromptExtmark = {
	id: number;
	start: number;
	end: number;
	virtual: boolean;
	typeId: number;
};

type ExtmarksControllerLike = {
	registerType(typeName: string): number;
	getTypeId(typeName: string): number | null;
	create(options: { start: number; end: number; virtual?: boolean; typeId?: number; styleId?: number; priority?: number; metadata?: unknown }): number;
	delete(id: number): boolean;
	getAllForTypeId(typeId: number): PromptExtmark[];
	getMetadataFor(extmarkId: number): unknown;
	clear(): void;
};

type TextareaLike = {
	plainText?: string;
	getTextRange?: (start: number, end: number) => string;
	cursorOffset?: number;
	setText?: (value: string) => void;
	insertText?: (value: string) => void;
	deleteCharBackward?: () => boolean;
	extmarks?: ExtmarksControllerLike;
	syntaxStyle?: SyntaxStyle | null;
};

type AttachmentMetadata = {
	attachment: PromptAttachment;
	text: string;
};

function toPromptAttachment(file: FileContent): PromptAttachment {
	const visual = getFileVisual(file);
	return { ...file, badge: { icon: visual.icon, label: visual.label, color: visual.color } };
}

function buildAttachmentText(file: FileContent): string {
	const meta = formatAttachmentMetadata(file);
	return `${formatAttachmentBadge(file)}${meta ? ` ${meta}` : ''}`;
}

function getAttachmentTypeId(textarea: TextareaLike): number | null {
	if (!textarea.extmarks) return null;
	return textarea.extmarks.getTypeId(ATTACHMENT_EXTMARK_TYPE) ?? textarea.extmarks.registerType(ATTACHMENT_EXTMARK_TYPE);
}

function getAttachmentStyleId(textarea: TextareaLike, attachment: PromptAttachment): number | undefined {
	if (!textarea.syntaxStyle) textarea.syntaxStyle = promptSyntaxStyle;
	const style = textarea.syntaxStyle;
	const styleName = `prompt-attachment-${attachment.badge.color.replace(/[^a-zA-Z0-9]/g, '')}`;
	return style.getStyleId(styleName) ?? style.registerStyle(styleName, {
		fg: c.bg,
		bg: attachment.badge.color,
		bold: true,
	});
}

function syncAttachmentsFromExtmarks(textarea: TextareaLike | null): PromptAttachment[] {
	if (!textarea?.extmarks) return [];
	const typeId = textarea.extmarks.getTypeId(ATTACHMENT_EXTMARK_TYPE);
	if (typeId == null) return [];
	return textarea.extmarks
		.getAllForTypeId(typeId)
		.sort((a, b) => a.start - b.start)
		.map((mark) => textarea.extmarks?.getMetadataFor(mark.id))
		.filter((metadata): metadata is AttachmentMetadata => {
			return !!metadata && typeof metadata === 'object' && 'attachment' in metadata;
		})
		.map((metadata) => metadata.attachment);
}

function stripAttachmentText(text: string, textarea: TextareaLike | null, preserveWhitespace = false): string {
	if (!textarea?.extmarks) return text;
	const typeId = textarea.extmarks.getTypeId(ATTACHMENT_EXTMARK_TYPE);
	if (typeId == null) return text;

	let result = text;
	const marks = textarea.extmarks
		.getAllForTypeId(typeId)
		.map((mark) => textarea.extmarks?.getMetadataFor(mark.id))
		.filter((metadata): metadata is AttachmentMetadata => {
			return !!metadata && typeof metadata === 'object' && 'text' in metadata;
		});

	for (const mark of marks) {
		result = result.replace(mark.text, '');
	}
	if (preserveWhitespace) return result;
	return result.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ');
}

function PromptStats({ meter, elapsedMs, tokenUsage, width }: Pick<PromptBarProps, 'meter' | 'elapsedMs' | 'tokenUsage' | 'width'>) {
	useActivityClock(!!meter?.active);
	const live = meter?.snapshot();
	const usage = live ?? tokenUsage;
	const elapsed = live?.elapsedMs ?? elapsedMs;
	if (!usage) return null;
	return (
		<box flexDirection="row" gap={1} height={1} flexShrink={0}>
			{elapsed != null && <text fg={c.subtext}>{(elapsed / 1000).toFixed(1)}s</text>}
			<text fg={c.inputTokens}>{live?.estimated ? '~' : ''}↑{usage.input}</text>
			<text fg={c.outputTokens}>↓{usage.output}</text>
			{!!live?.speed && Number(width) >= 78 && <text fg={c.subtext}>{live.speed} t/s</text>}
		</box>
	);
}

export function renderPromptBar(props: PromptBarProps) {
	const {
		isLoading, inputKey, placeholder, onSubmit, hasModel,
		agent, model, provider, thinkingEffort, initialValue, width,
		elapsedMs, tokenUsage, focused = true, accentColor,
		onTextChange, onGetTextarea, onPositionChange, onGetPromptBar, onSubmitIntercept,
	} = props;

	const textareaRef = useRef<TextareaLike | null>(null);
	const boxRef = useRef<unknown>(null);
	const attachmentsRef = useRef<PromptAttachment[]>([]);
	const pasteIndex = useRef(0);
	const expandedPaste = useRef(false);
	const [pasteCount, setPasteCount] = useState(0);
	const maxRows = Math.max(2, Math.floor((props.termHeight ?? 20) * 0.3));
	const pasteMarks = useCallback(() => {
		const marks = textareaRef.current?.extmarks;
		const type = marks?.getTypeId('prompt-paste');
		if (!marks || type == null) return [];
		return marks.getAllForTypeId(type).flatMap(mark => {
			const content = marks.getMetadataFor(mark.id);
			return typeof content === 'string' ? [{ ...mark, content }] : [];
		});
	}, []);
	const readDraft = useCallback(() => {
		const editor = textareaRef.current;
		const text = editor?.plainText ?? '';
		const marks = pasteMarks();
		const expanded = expandPastes(text, marks, (a, b) => a === b ? '' : editor?.getTextRange?.(a, b) ?? text.slice(a, b));
		return stripAttachmentText(expanded, editor, true);
	}, [pasteMarks]);
	const foldPaste = useCallback((content: string) => {
		const editor = textareaRef.current;
		const label = pasteLabel(content, pasteIndex.current + 1);
		if (!label || !editor?.insertText || !editor.extmarks) return false;
		const typeId = editor.extmarks.getTypeId('prompt-paste') ?? editor.extmarks.registerType('prompt-paste');
		pasteIndex.current++;
		editor.insertText(label);
		const end = editor.cursorOffset ?? label.length;
		editor.extmarks.create({ start: end - label.length, end, typeId, virtual: true, metadata: content });
		setPasteCount(pasteMarks().length);
		return true;
	}, [pasteMarks]);
	const restoreDraft = useCallback((text: string) => {
		const editor = textareaRef.current;
		editor?.setText?.('');
		if (!foldPaste(text)) editor?.setText?.(text);
	}, [foldPaste]);
	const [showHint, setShowHint] = useState(false);
	const [charCount, setCharCount] = useState(0);
	const [attachments, setAttachments] = useState<PromptAttachment[]>([]);

	const syncAttachments = useCallback(() => {
		const next = syncAttachmentsFromExtmarks(textareaRef.current);
		const previous = attachmentsRef.current;
		attachmentsRef.current = next;
		const same = next.length === previous.length && next.every((attachment, index) => {
			const other = previous[index];
			return attachment.url === other?.url && attachment.badge.label === other?.badge.label && attachment.type === other?.type;
		});
		if (!same) setAttachments(next);
		return next;
	}, []);

	const addAttachment = useCallback((file: FileContent, options?: AttachmentInsertOptions) => {
		const textarea = textareaRef.current;
		if (!textarea) return;
		const typeId = getAttachmentTypeId(textarea);
		if (typeId == null) return;

		const attachment = toPromptAttachment(file);
		const badgeText = buildAttachmentText(file);
		const insertText = ` ${badgeText} `;
		const replaceRange = options?.replaceRange;

		let start = textarea.cursorOffset ?? (textarea.plainText?.length ?? 0);
		if (replaceRange && textarea.plainText != null && textarea.setText) {
			const before = textarea.plainText.slice(0, replaceRange.start);
			const after = textarea.plainText.slice(replaceRange.end);
			textarea.setText(`${before}${insertText}${after}`);
			start = before.length;
			textarea.cursorOffset = start + insertText.length;
		} else if (textarea.insertText) {
			textarea.insertText(insertText);
		} else if (textarea.setText) {
			const current = textarea.plainText ?? '';
			const offset = textarea.cursorOffset ?? current.length;
			textarea.setText(`${current.slice(0, offset)}${insertText}${current.slice(offset)}`);
			start = offset;
			textarea.cursorOffset = offset + insertText.length;
		}
		const end = textarea.cursorOffset ?? start + insertText.length;
		textarea.extmarks?.create({
			start,
			end: Math.max(start, end),
			virtual: true,
			typeId,
			styleId: getAttachmentStyleId(textarea, attachment),
			priority: 10,
			metadata: { attachment, text: insertText } satisfies AttachmentMetadata,
		});
		syncAttachments();
	}, [syncAttachments]);

	// Expose PromptBarRef to parent
	useEffect(() => {
		if (!onGetPromptBar) return;
		onGetPromptBar({
			readDraft, restoreDraft,
			addAttachment,
			getAttachments() { return syncAttachments(); },
			clearAttachments() {
				textareaRef.current?.extmarks?.clear();
				attachmentsRef.current = [];
				setAttachments([]);
			},
			setText(text: string, cursorOffset?: number) {
				textareaRef.current?.setText?.(text);
				if (cursorOffset !== undefined && textareaRef.current) textareaRef.current.cursorOffset = cursorOffset;
			},
		});
	}, [addAttachment, onGetPromptBar, syncAttachments, readDraft, restoreDraft]);

	const handleContentChange = useCallback(() => {
		const textarea = textareaRef.current;
		setPasteCount(pasteMarks().length);
		if (!textarea?.plainText) {
			expandedPaste.current = false;
			syncAttachments();
			onTextChange?.('', 0);
			setShowHint((previous) => (previous ? false : previous));
			return;
		}
		const text = stripAttachmentText(textarea.plainText, textarea);
		const hint = text.length >= COMPACT_THRESHOLD;
		setShowHint((previous) => (previous === hint ? previous : hint));
		if (hint) setCharCount(text.length);
		syncAttachments();
		onTextChange?.(text, textarea.cursorOffset ?? text.length);
	}, [onTextChange, syncAttachments]);

	useEffect(() => {
		const textarea = textareaRef.current;
		if (textarea && initialValue !== undefined && initialValue !== null) {
			const current = textarea.plainText ?? '';
			if (current !== initialValue || pasteLabel(initialValue, 1)) restoreDraft(initialValue);
		}
	}, [inputKey, initialValue]);

	useEffect(() => {
		if (onPositionChange && boxRef.current) {
			const updatePosition = () => {
				const el = boxRef.current as { y?: number; x?: number; width?: number } | null;
				if (el) onPositionChange({ top: el.y ?? 0, left: el.x ?? 0, width: el.width ?? 0 });
			};
			const interval = setInterval(updatePosition, 100);
			return () => clearInterval(interval);
		}
	}, [onPositionChange]);

	const handleSubmit = useCallback(() => {
		const textarea = textareaRef.current;
		const folded = pasteMarks().length > 0;
		const containsPaste = folded || expandedPaste.current;
		const text = containsPaste ? readDraft() : readDraft().trim();
		const pastePreview = folded ? stripAttachmentText(textarea?.plainText ?? '', textarea, true) : undefined;
		const currentAttachments = syncAttachments();
		if (!text && currentAttachments.length === 0) return;
		if (!containsPaste && onSubmitIntercept?.(text)) return;
		textarea?.extmarks?.clear();
		attachmentsRef.current = [];
		setAttachments([]);
		setShowHint(false);
		setCharCount(0);
		// Submission may synchronously remount the input or navigate away.
		// Finish all input cleanup before handing control to the parent.
		setPasteCount(0);
		pasteIndex.current = 0;
		expandedPaste.current = false;
		onSubmit({ text, attachments: currentAttachments, ...(containsPaste ? { containsPaste, pastePreview } : {}) });
	}, [onSubmit, onSubmitIntercept, syncAttachments]);

	const handlePaste = useCallback(async (event: { bytes?: Uint8Array; preventDefault?: () => void }) => {
		if (!event.bytes || event.bytes.length === 0) { const clipboardFile = await readClipboardAttachment(); if (clipboardFile) { addAttachment(clipboardFile); event.preventDefault?.(); } return; }
		const pastedFile = readPastedBytesAttachment(event.bytes);
		if (pastedFile) {
			addAttachment(pastedFile);
			event.preventDefault?.();
			return;
		}
		const decoder = new TextDecoder();
		const raw = decoder.decode(event.bytes).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
		const pastedContent = raw.trim();

		if (!pastedContent) {
			const clipboardFile = await readClipboardAttachment();
			if (clipboardFile) {
				addAttachment(clipboardFile);
				event.preventDefault?.();
			}
			return;
		}

		const filePath = raw.includes('\n') ? null : resolvePastedFilePath(pastedContent, process.platform);
		if (!filePath && foldPaste(raw)) {
			event.preventDefault?.();
			return;
		}
		if (filePath) {
			event.preventDefault?.();
			const attachment = await readLocalAttachment(filePath);
			if (attachment) {
				addAttachment(attachment);
			} else if (!foldPaste(raw)) {
				textareaRef.current?.insertText?.(raw);
			}
		}
	}, [addAttachment, foldPaste]);

	const { rootWidth, bodyWidth } = resolvePromptBarWidths(width);
	const barColor = accentColor ?? c.accent;

	if (!hasModel && !isLoading) {
		return (
			<box flexDirection="row" width={rootWidth}>
				<box width={1} backgroundColor={barColor} height={'auto'} />
				<box flexDirection="row" alignItems="center" backgroundColor={c.bgBar} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} width={bodyWidth}>
					<text fg={c.warn}>●</text>
					<text fg={c.dim}> Connect a provider to get started — </text>
					<text fg={c.accent}>Ctrl+P</text>
					<text fg={c.dim}> → connect provider</text>
				</box>
			</box>
		);
	}

	return (
		<box flexDirection="column" width={rootWidth} ref={(r: unknown) => { boxRef.current = r; }}>
			<box flexDirection="row" width={'100%'}>
				<box width={1} backgroundColor={barColor} height={'auto'} />
				<box flexDirection="row" alignItems="center" backgroundColor={c.bgBar} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1} width={bodyWidth}>
					<box flexDirection="column" flexGrow={1} paddingLeft={2}>
						{
							pasteCount > 0 && <box height={1} onMouseDown={() => {
								const editor = textareaRef.current;
								const mark = pasteMarks().at(-1);
								if (!editor || !mark) return;
								editor.cursorOffset = mark.end;
								if (editor.deleteCharBackward?.()) {
									expandedPaste.current = true;
									editor.insertText?.(mark.content);
								}
							}}><text fg={c.dim}>Expand last paste · {pasteCount}</text></box>
						}
						{showHint && (
							<box height={1}><text fg={c.warn}>{charCount.toLocaleString()} chars</text></box>
						)}
						<box minHeight={1} maxHeight={maxRows}>
							<box flexDirection="row" flexGrow={1} gap={1}>
								<text fg={attachments.length > 0 ? attachments[0]?.badge.color ?? c.accent : c.accent}>›</text>
								<box flexGrow={1}>
									<textarea
										key={inputKey}
										placeholder={placeholder}
										minHeight={1}
										maxHeight={maxRows}
										width={'100%'}
										wrapMode="char"
										initialValue={initialValue}
										keyBindings={[
											{ name: 'return', action: 'submit' },
											{ name: 'return', shift: true, action: 'newline' },
										]}
										ref={(r: unknown) => { textareaRef.current = r as TextareaLike; onGetTextarea?.(r); }}
										onContentChange={handleContentChange}
										onPaste={handlePaste}
										onSubmit={handleSubmit}
										focused={focused}
									/>
								</box>
							</box>
						</box>
						<box height={1} />
						<box flexDirection="row" justifyContent="space-between" alignItems="center" height={1}>
							<box flexDirection="row" gap={2} alignItems="center" flexShrink={1} overflow="hidden" height={1}>
								<text fg={barColor}>{titlecase(agent)}</text>
								<text fg={c.dim}>{model}</text>
								<text fg={c.subtext}>{provider}</text>
								{thinkingEffort && thinkingEffort !== 'none' && <text fg={c.warn}>{thinkingEffort}</text>}
							</box>
							{(tokenUsage || props.meter) && <PromptStats meter={props.meter} elapsedMs={elapsedMs} tokenUsage={tokenUsage} width={width} />}
						</box>
					</box>
				</box>
			</box>
		</box>
	);
}

export const PromptBar = memo(renderPromptBar);
