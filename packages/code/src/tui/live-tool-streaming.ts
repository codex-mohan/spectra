import { parse as parsePartialJson } from 'partial-json';

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseToolArguments(rawJson: string, fallback: Record<string, unknown>): Record<string, unknown> {
	if (!rawJson) return fallback;
	try {
		const parsed = parsePartialJson(rawJson);
		return isRecord(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

export function toolResultText(content: unknown): string {
	if (!Array.isArray(content)) return '';
	return content
		.filter((block): block is { type: 'text'; text: string } => {
			if (!isRecord(block)) return false;
			return block.type === 'text' && typeof block.text === 'string';
		})
		.map((block) => block.text)
		.join('\n');
}

export function toolResultImages(content: unknown): Array<{ data: string; mimeType: string }> {
	if (!Array.isArray(content)) return [];
	return content.flatMap(block => {
		if (!isRecord(block) || block.type !== 'image' || typeof block.data !== 'string' ||
			typeof block.mimeType !== 'string' || !/^image\/(png|jpeg|gif|webp)$/i.test(block.mimeType)) return [];
		return [{ data: block.data, mimeType: block.mimeType }];
	});
}

export function previewSize(width: number, height: number) {
	return { width: Math.min(44, Math.max(1, width - 12)), height: Math.max(1, Math.min(10, Math.floor(height / 3))) };
}
