import type { CustomProviderConfig } from '../../services/config.js';

export type ProviderFormValues = {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
	models: string[];
	enabled: boolean;
};

export type ProviderFormErrors = {
	id?: string;
	baseUrl?: string;
	models?: string;
	modelRows?: Record<number, string>;
};

export type ProvidersLayout = 'split' | 'stack';

export const CHROME_ROWS = 10;

/** The id used on disk and in the provider registry. */
export function normalizeProviderId(raw: string): string {
	return raw.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
}

export function emptyProviderForm(): ProviderFormValues {
	return { id: '', name: '', baseUrl: '', apiKey: '', models: [], enabled: true };
}

export function providerFormFromConfig(id: string, config: CustomProviderConfig): ProviderFormValues {
	const models = Object.keys(config.models ?? {});
	return {
		id,
		name: config.name ?? '',
		baseUrl: config.baseUrl ?? '',
		apiKey: config.apiKey ?? '',
		models,
		enabled: config.enabled !== false,
	};
}

function isValidBaseUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
	} catch {
		return false;
	}
}

export function validateProviderForm(
	values: ProviderFormValues,
	context: { existingIds: readonly string[]; reservedIds: readonly string[]; editingId?: string },
): ProviderFormErrors {
	const errors: ProviderFormErrors = {};
	const id = normalizeProviderId(values.id);
	if (!id) {
		errors.id = 'Provider ID is required';
	} else if (!/[a-z0-9]/.test(id)) {
		errors.id = 'Provider ID needs at least one letter or number';
	} else if (id !== context.editingId && context.existingIds.includes(id)) {
		errors.id = `"${id}" already exists — edit it instead`;
	} else if (id !== context.editingId && context.reservedIds.includes(id)) {
		errors.id = `"${id}" is a built-in provider`;
	}

	const baseUrl = values.baseUrl.trim();
	if (!baseUrl) {
		errors.baseUrl = 'Base URL is required';
	} else if (!isValidBaseUrl(baseUrl)) {
		errors.baseUrl = 'Use an absolute http(s) URL';
	}

	const seen = new Set<string>();
	const modelRows: Record<number, string> = {};
	values.models.forEach((raw, index) => {
		const modelId = raw.trim();
		if (!modelId) return;
		if (/\s/.test(modelId)) {
			modelRows[index] = 'Model IDs cannot contain spaces';
			return;
		}
		if (seen.has(modelId)) {
			modelRows[index] = `Duplicate model "${modelId}"`;
			return;
		}
		seen.add(modelId);
	});
	if (Object.keys(modelRows).length > 0) {
		errors.modelRows = modelRows;
		errors.models = 'Fix the highlighted model IDs';
	}
	return errors;
}

/** Keep headers and per-model metadata that the form does not edit. */
export function buildProviderConfig(values: ProviderFormValues, existing?: CustomProviderConfig): CustomProviderConfig {
	const id = normalizeProviderId(values.id);
	const models: NonNullable<CustomProviderConfig['models']> = {};
	const previous = existing?.models ?? {};
	for (const raw of values.models) {
		const modelId = raw.trim();
		if (!modelId) continue;
		models[modelId] = previous[modelId] ?? { name: modelId };
	}
	return {
		...existing,
		name: values.name.trim() || id,
		baseUrl: values.baseUrl.trim(),
		apiKey: values.apiKey.trim() || undefined,
		models: Object.keys(models).length > 0 ? models : undefined,
		enabled: values.enabled,
	};
}

export function resolveProvidersLayout(width: number, height: number): ProvidersLayout {
	return width >= 96 && height >= 24 ? 'split' : 'stack';
}

export function filterProviders(
	entries: readonly [string, CustomProviderConfig][],
	query: string,
): [string, CustomProviderConfig][] {
	const q = query.trim().toLowerCase();
	const sorted = [...entries].sort(([aId, a], [bId, b]) => {
		const byName = (a.name || aId).localeCompare(b.name || bId);
		return byName !== 0 ? byName : aId.localeCompare(bId);
	});
	if (!q) return sorted;
	return sorted.filter(([id, config]) => {
		if (id.toLowerCase().includes(q)) return true;
		if ((config.name || '').toLowerCase().includes(q)) return true;
		if (config.baseUrl.toLowerCase().includes(q)) return true;
		return Object.keys(config.models ?? {}).some((modelId) => modelId.toLowerCase().includes(q));
	});
}

export function statusLabel(config: CustomProviderConfig): { text: string; tone: 'success' | 'warn' } {
	if (config.enabled === false) return { text: 'disabled', tone: 'warn' };
	const modelCount = Object.keys(config.models ?? {}).length;
	return { text: `${modelCount} model${modelCount === 1 ? '' : 's'}`, tone: 'success' };
}

export function maskedApiKey(apiKey: string | undefined): string {
	if (!apiKey) return 'not set';
	if (apiKey.length <= 8) return '••••••••';
	return `${apiKey.slice(0, 3)}${'•'.repeat(Math.min(12, Math.max(4, apiKey.length - 6)))}${apiKey.slice(-3)}`;
}
