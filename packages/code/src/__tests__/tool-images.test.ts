import { expect, it } from 'vitest';
import { previewSize, toolResultImages } from '../tui/live-tool-streaming.js';
import { sdkMessagesToChatMessages } from '../tui/utils/session-messages.js';

it('restores image-only reads and mixed results without converting user attachments to tool images', () => {
	const image = { type: 'image', mimeType: 'image/png', data: 'YQ==' };
	const result = { role: 'toolResult', toolName: 'read', content: [image] };
	const { messages } = sdkMessagesToChatMessages({ messages: [
		{ role: 'user', content: [image] }, result,
		{ ...result, content: [image, { type: 'text', text: 'Updated' }] },
	] });
	expect(messages[0].images).toBeUndefined();
	expect(messages[0].attachments).toHaveLength(1);
	expect(messages[1].images).toEqual([{ mimeType: 'image/png', data: 'YQ==' }]);
	expect(messages[2].content).toBe('Updated');
	expect(toolResultImages([{}, { ...image, mimeType: 'text/html' }])).toEqual([]);
});

it('bounds tool previews on resize', () => {
	expect(previewSize(120, 40)).toEqual({ width: 44, height: 10 });
	expect(previewSize(32, 15)).toEqual({ width: 20, height: 5 });
});
