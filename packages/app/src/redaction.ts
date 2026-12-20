export interface RedactionOptions {
	/** Exact secret values to replace anywhere in strings. */
	secrets?: readonly string[];
	/**
	 * Named secrets stored as `{{secret:NAME}}` placeholders.
	 * The placeholder survives in traces and can be rehydrated at replay time.
	 */
	secretRefs?: Readonly<Record<string, string>>;
	/** Additional object keys whose values must always be redacted. */
	sensitiveKeys?: readonly string[];
	replacement?: string;
	/** Also replace email addresses with the redaction marker. */
	redactEmails?: boolean;
}

const DEFAULT_SENSITIVE_KEYS = [
	'apikey',
	'xapikey',
	'authorization',
	'proxyauthorization',
	'auth',
	'cookie',
	'setcookie',
	'credential',
	'credentials',
	'privatekey',
	'password',
	'passwd',
	'pwd',
	'token',
	'accesstoken',
	'refreshtoken',
	'idtoken',
	'authtoken',
	'clientsecret',
	'apisecret',
	'secret',
];

function normalizedKey(key: string): string {
	return key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function isSensitiveKey(normalized: string, extra: ReadonlySet<string>): boolean {
	if (DEFAULT_SENSITIVE_KEYS.includes(normalized) || extra.has(normalized)) return true;
	if (normalized.endsWith('apikey') || normalized.endsWith('password') || normalized.endsWith('passwd')) return true;
	if (normalized.endsWith('token') || normalized.startsWith('secret') || normalized.endsWith('secret')) return true;
	if (normalized.endsWith('cookie')) return true;
	return normalized.endsWith('privatekey');
}

const TOKEN_PATTERNS: readonly RegExp[] = [
	/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
	/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
];

const KEY_VALUE_PATTERN =
	/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token|authorization)\b\s*[:=]\s*["']?)([^"'\s,;&}]+)/gi;
const URL_CREDENTIAL_PATTERN = /(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/gi;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export class Redactor {
	private readonly secretReplacements: readonly { needle: string; placeholder: string }[];
	private readonly secretPlaceholderPattern = /\u0000SPECTRA_SECRET_(\d+)\u0000/g;
	private readonly sensitiveKeys: ReadonlySet<string>;
	private readonly replacement: string;
	private readonly redactEmails: boolean;

	constructor(options: RedactionOptions = {}) {
		if (options === null || typeof options !== 'object') throw new TypeError('Redaction options must be an object');
		const replacement = options.replacement ?? '[REDACTED]';
		if (typeof replacement !== 'string' || replacement.length === 0) {
			throw new TypeError('Redaction replacement must be a nonempty string');
		}
		this.replacement = replacement;
		this.redactEmails = options.redactEmails ?? false;
		const replacements = new Map<string, string>();
		for (const secret of options.secrets ?? []) {
			if (typeof secret !== 'string') throw new TypeError('Redaction secrets must be strings');
			if (secret.length > 0 && !replacements.has(secret)) replacements.set(secret, replacement);
		}
		for (const [name, value] of Object.entries(options.secretRefs ?? {})) {
			if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
				throw new TypeError('Secret reference names may contain only letters, digits, underscores, dots, and hyphens');
			}
			if (typeof value !== 'string' || value.length === 0) {
				throw new TypeError(`Secret reference "${name}" must be a nonempty string`);
			}
			replacements.set(value, `{{secret:${name}}}`);
		}
		this.secretReplacements = [...replacements.entries()]
			.map(([needle, placeholder]) => ({ needle, placeholder }))
			.sort((a, b) => b.needle.length - a.needle.length);
		this.sensitiveKeys = new Set((options.sensitiveKeys ?? []).map(key => {
			if (typeof key !== 'string' || !key.trim()) throw new TypeError('Sensitive redaction keys must be nonempty strings');
			return normalizedKey(key);
		}));
	}

	redactString(input: string): string {
		if (typeof input !== 'string') throw new TypeError('Redactor input must be a string');
		const placeholders: string[] = [];
		let output = input;
		for (const { needle, placeholder } of this.secretReplacements) {
			if (!output.includes(needle)) continue;
			const marker = `\u0000SPECTRA_SECRET_${placeholders.length}\u0000`;
			placeholders.push(placeholder);
			output = output.split(needle).join(marker);
		}
		output = output.replace(TOKEN_PATTERNS[0], (_match, scheme: string) => `${scheme} ${this.replacement}`);
		for (let index = 1; index < TOKEN_PATTERNS.length; index++) {
			output = output.replace(TOKEN_PATTERNS[index], this.replacement);
		}
		output = output.replace(KEY_VALUE_PATTERN, (_match, prefix: string) => `${prefix}${this.replacement}`);
		output = output.replace(URL_CREDENTIAL_PATTERN, (_match, prefix: string) =>
			`${prefix}${this.replacement}:${this.replacement}@`);
		if (this.redactEmails) output = output.replace(EMAIL_PATTERN, this.replacement);
		output = output.replace(this.secretPlaceholderPattern, (_match, index: string) => placeholders[Number(index)] ?? this.replacement);
		return output;
	}

	redactValue(value: unknown): unknown {
		return this.visit(value, new Set(), 0);
	}

	private visit(value: unknown, active: Set<object>, depth: number): unknown {
		if (depth > 32) return '[MAX DEPTH]';
		if (typeof value === 'string') return this.redactString(value);
		if (value === null || value === undefined) return value;
		if (typeof value === 'number' || typeof value === 'boolean') return value;
		if (typeof value === 'bigint') return value.toString();
		if (typeof value === 'symbol') return value.toString();
		if (typeof value === 'function') return '[Function]';
		if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
		if (value instanceof Error) {
			return {
				name: value.name,
				message: this.redactString(value.message),
				...(value.stack ? { stack: this.redactString(value.stack) } : {}),
			};
		}
		if (value instanceof RegExp) return value.toString();
		if (value instanceof URL) return this.redactString(value.toString());
		if (ArrayBuffer.isView(value)) return `[Binary ${value.byteLength} bytes]`;
		if (value instanceof ArrayBuffer) return `[Binary ${value.byteLength} bytes]`;
		if (typeof value !== 'object') return this.redactString(String(value));
		if (active.has(value)) return '[Circular]';
		active.add(value);
		try {
			if (Array.isArray(value)) return value.map(entry => this.visit(entry, active, depth + 1));
			if (value instanceof Set) return [...value].map(entry => this.visit(entry, active, depth + 1));
			if (value instanceof Map) {
				return [...value.entries()].map(([key, entry]) => [
					this.visit(key, active, depth + 1),
					this.visit(entry, active, depth + 1),
				]);
			}
			const record: Record<string, unknown> = {};
			for (const [key, entry] of Object.entries(value)) {
				if (isSensitiveKey(normalizedKey(key), this.sensitiveKeys)) {
					if (entry === undefined) record[key] = undefined;
					else if (typeof entry === 'string') {
						const redacted = this.redactString(entry);
						record[key] = redacted === entry ? this.replacement : redacted;
					} else record[key] = this.replacement;
				} else {
					record[key] = this.visit(entry, active, depth + 1);
				}
			}
			return record;
		} finally {
			active.delete(value);
		}
	}
}

const SECRET_REF_PATTERN = /\{\{secret:([A-Za-z0-9_.-]+)\}\}/g;

/** Replace known `{{secret:NAME}}` placeholders in a redacted value without mutating the source. */
export function rehydrateSecretPlaceholders<T>(value: T, secretRefs: Readonly<Record<string, string>>): T {
	if (!secretRefs || typeof secretRefs !== 'object') throw new TypeError('Secret references must be an object');
	const replacement = (input: string): string => input.replace(SECRET_REF_PATTERN, (match, name: string) => {
		const secret = secretRefs[name];
		return typeof secret === 'string' ? secret : match;
	});
	const visit = (entry: unknown): unknown => {
		if (typeof entry === 'string') return replacement(entry);
		if (Array.isArray(entry)) return entry.map(visit);
		if (!entry || typeof entry !== 'object') return entry;
		const output: Record<string, unknown> = {};
		for (const [key, nested] of Object.entries(entry)) output[key] = visit(nested);
		return output;
	};
	return visit(value) as T;
}
