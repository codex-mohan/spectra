import type { AssistantMessage, TextContent, ThinkingContent, ToolCall } from '@mohanscodex/spectra-ai';
import type { ContentBlock } from './types.js';

export function titlecase(str: string): string {
	return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function genId(): string {
	return Math.random().toString(36).slice(2, 9);
}

export function getMessageBlocks(msg: AssistantMessage): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	for (const c of msg.content) {
		if (c.type === 'text') blocks.push({ type: 'text', content: (c as TextContent).text });
		else if (c.type === 'thinking') blocks.push({ type: 'thinking', content: (c as ThinkingContent).thinking });
		else if (c.type === 'toolCall') {
			const tc = c as ToolCall;
			blocks.push({ type: 'toolCall', name: tc.name, args: JSON.stringify(tc.arguments, null, 2) });
		}
	}
	return blocks;
}

export function blocksToText(blocks: readonly ContentBlock[]): string {
	return blocks
		.filter((block): block is ContentBlock & { type: 'text' } => block.type === 'text')
		.map((block) => block.content)
		.join('\n');
}
