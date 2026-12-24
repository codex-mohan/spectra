const SENSITIVE_KEYS = new Set([
	'authorization',
	'proxyauthorization',
	'xapikey',
	'apikey',
	'accesstoken',
	'refreshtoken',
	'authtoken',
	'clientsecret',
	'secret',
	'password',
	'credential',
	'credentials',
	'key',
	'token',
]);

const SECRET_PATTERNS: RegExp[] = [
	/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
	/((?:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password)\b\s*[:=]\s*["']?))[^\s"',;}]+/gi,
	/(\bAuthorization\s*[:=]\s*["']?(?:Bearer\s+)?)[^\s"',;}]+/gi,
	/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret)=)[^&#\s]+/gi,
	/\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,})\b/g,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
	/\bocg_[A-Za-z0-9_-]{8,}\b/g,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function redactText(input: string, knownSecrets: readonly string[] = []): string {
	let output = input;
	const secrets = [...new Set(knownSecrets.filter((secret) => secret.length >= 4))]
		.sort((left, right) => right.length - left.length);

	for (const secret of secrets) {
		output = output.split(secret).join('[REDACTED]');
	}

	for (const pattern of SECRET_PATTERNS) {
		output = output.replace(pattern, (match, prefix?: string) => {
			if (typeof prefix === 'string' && prefix.length > 0) return `${prefix}[REDACTED]`;
			return '[REDACTED]';
		});
	}

	return output;
}

export function redactValue(value: unknown, knownSecrets: readonly string[] = []): unknown {
	if (typeof value === 'string') return redactText(value, knownSecrets);
	if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
	if (Array.isArray(value)) return value.map((entry) => redactValue(entry, knownSecrets));
	if (value && typeof value === 'object') {
		const redacted: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (SENSITIVE_KEYS.has(normalizeKey(key))) {
				redacted[key] = '[REDACTED]';
				continue;
			}
			redacted[key] = redactValue(entry, knownSecrets);
		}
		return redacted;
	}
	return value;
}

export function redactJsonLine(line: string, knownSecrets: readonly string[] = []): string {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) return redactText(line, knownSecrets);
	try {
		return JSON.stringify(redactValue(JSON.parse(trimmed), knownSecrets));
	} catch {
		return redactText(line, knownSecrets);
	}
}

export function collectSecretValues(value: unknown): string[] {
	const secrets = new Set<string>();
	const visit = (current: unknown, sensitive: boolean): void => {
		if (typeof current === 'string') {
			if (sensitive && current.length >= 4) secrets.add(current);
			return;
		}
		if (Array.isArray(current)) {
			for (const entry of current) visit(entry, sensitive);
			return;
		}
		if (!current || typeof current !== 'object') return;
		for (const [key, entry] of Object.entries(current)) {
			visit(entry, sensitive || SENSITIVE_KEYS.has(normalizeKey(key)));
		}
	};
	visit(value, false);
	return [...secrets];
}
