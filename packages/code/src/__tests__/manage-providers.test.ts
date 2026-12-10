import { describe, expect, it } from 'vitest';
import type { CustomProviderConfig } from '../services/config.js';
import {
	buildProviderConfig,
	emptyProviderForm,
	filterProviders,
	maskedApiKey,
	normalizeProviderId,
	providerFormFromConfig,
	resolveProvidersLayout,
	validateProviderForm,
	type ProviderFormValues,
} from '../tui/ui/manage-providers-state.js';

function form(overrides: Partial<ProviderFormValues> = {}): ProviderFormValues {
	return { ...emptyProviderForm(), id: 'my-provider', baseUrl: 'https://api.example.com/v1', ...overrides };
}

describe('provider manager form', () => {
	it('normalizes ids the same way the registry looks them up', () => {
		expect(normalizeProviderId('  My Provider!  ')).toBe('my-provider-');
		expect(normalizeProviderId('OpenAI_Compat')).toBe('openai_compat');
	});

	it('requires a usable id, base URL, and unique model ids', () => {
		const errors = validateProviderForm(
			form({ id: '!!!', baseUrl: 'not a url', models: ['repeat', 'repeat', 'has space'] }),
			{ existingIds: [], reservedIds: [] },
		);
		expect(errors.id).toContain('letter or number');
		expect(validateProviderForm(form({ id: '   ' }), { existingIds: [], reservedIds: [] }).id).toContain('required');
		expect(errors.baseUrl).toBe('Use an absolute http(s) URL');
		expect(errors.modelRows?.[1]).toContain('Duplicate');
		expect(errors.modelRows?.[2]).toContain('spaces');
	});

	it('rejects collisions with saved and built-in providers', () => {
		const saved = validateProviderForm(form({ id: 'taken' }), { existingIds: ['taken'], reservedIds: [] });
		expect(saved.id).toContain('already exists');
		const reserved = validateProviderForm(form({ id: 'anthropic' }), { existingIds: [], reservedIds: ['anthropic'] });
		expect(reserved.id).toContain('built-in');
		const editing = validateProviderForm(form({ id: 'taken' }), {
			existingIds: ['taken'],
			reservedIds: [],
			editingId: 'taken',
		});
		expect(editing.id).toBeUndefined();
	});

	it('keeps headers and metadata for models the edit leaves in place', () => {
		const existing: CustomProviderConfig = {
			name: 'Old',
			baseUrl: 'https://old.example.com/v1',
			headers: { 'X-Team': 'infra' },
			models: {
				keep: { name: 'Keep', contextWindow: 200000, maxOutput: 8192 },
				drop: { name: 'Drop' },
				'new-model': { name: 'new-model' },
			},
			enabled: false,
		};
		const fromConfig = providerFormFromConfig('old', existing);
		const config = buildProviderConfig(
			{ ...fromConfig, baseUrl: 'https://new.example.com/v1', models: ['keep', 'new-model'], enabled: true },
			existing,
		);
		expect(config.headers).toEqual({ 'X-Team': 'infra' });
		expect(config.models?.keep).toEqual({ name: 'Keep', contextWindow: 200000, maxOutput: 8192 });
		expect(config.models?.drop).toBeUndefined();
		expect(config.models?.['new-model']).toEqual({ name: 'new-model' });
		expect(config.enabled).toBe(true);
	});

	it('treats an empty model list as no declared models', () => {
		const config = buildProviderConfig(form({ models: [] }));
		expect(config.models).toBeUndefined();
	});

	it('filters providers by name, endpoint, and model id', () => {
		const entries: [string, CustomProviderConfig][] = [
			['alpha', { name: 'Alpha', baseUrl: 'https://alpha.dev/v1', models: { 'alpha-large': { name: 'Large' } } }],
			['beta', { name: 'Beta Lab', baseUrl: 'https://beta.dev/v1' }],
		];
		expect(filterProviders(entries, 'beta').map(([id]) => id)).toEqual(['beta']);
		expect(filterProviders(entries, 'alpha-large').map(([id]) => id)).toEqual(['alpha']);
		expect(filterProviders(entries, 'https://alpha.dev').map(([id]) => id)).toEqual(['alpha']);
		expect(filterProviders(entries, '').map(([id]) => id)).toEqual(['alpha', 'beta']);
	});

	it('switches to a split layout only when the terminal can hold both panes', () => {
		expect(resolveProvidersLayout(120, 36)).toBe('split');
		expect(resolveProvidersLayout(95, 36)).toBe('stack');
		expect(resolveProvidersLayout(120, 23)).toBe('stack');
	});

	it('never leaks a stored key in the detail pane', () => {
		expect(maskedApiKey('sk-1234567890abcdef')).toBe('sk-••••••••••••def');
		expect(maskedApiKey(undefined)).toBe('not set');
	});
});
