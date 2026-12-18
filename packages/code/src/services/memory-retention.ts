import { loadConfig } from './config.js';
import { changeNote, readNote } from './memory-documents.js';

// Only retain canonical values. Never copy arbitrary conversation text into persistent context.
const patterns = [
	{ key: 'answers', match: /^i prefer (concise|short|detailed|brief) (?:answers|responses)$/i },
	{ key: 'package-manager', match: /^i prefer (bun|pnpm|npm|yarn)(?: as my package manager)?$/i },
	{ key: 'language', match: /^i prefer (rust|typescript|javascript|python|go|java|c\+\+)$/i },
	{ key: 'testing', match: /^this project uses (vitest|jest|pytest|cargo test)(?: for testing)?$/i },
];

export function learnedPreferences(cwd: string, projectOnly?: boolean, projectScope = true) {
	const notes: string[] = [];
	for (const { key } of patterns) {
		const local = key === 'testing';
		if (local ? !projectScope : projectOnly) continue;
		try {
			const id = 'learned/' + key;
			const note = readNote(cwd, local ? 'workspace' : 'global', id);
			if (note && !note.archived && note.source === 'user-declaration') notes.push('[' + id + '] ' + note.body);
		} catch {
			// One unreadable note should not hide the remaining preferences.
		}
	}
	return notes;
}

export function retainPreference(cwd: string, text: string) {
	if (text.length > 120 || /[\r\n]/.test(text)) return;
	const input = text.trim().replace(/[.!]$/, '').replace(/^remember (?:that )?/i, '');
	for (const { key, match } of patterns) {
		const value = match.exec(input)?.[1].toLowerCase();
		if (!value) continue;
		const config = loadConfig(cwd).memory;
		const scope = key === 'testing' ? 'workspace' : 'global';
		if (config?.enabled === false || config?.autoCapture === false ||
			(scope === 'workspace' && config?.projectScope === false)) return;
		const id = 'learned/' + key;
		const old = readNote(cwd, scope, id);
		const body = (scope === 'global' ? 'User preference for ' + key : 'Project test runner') + ': ' + value;
		// A manually edited document must never be silently replaced.
		if (old && (old.archived || old.source !== 'user-declaration' || old.body === body ||
			old.description !== old.body || old.name !== key)) return;
		return changeNote(cwd, scope, 'save', { id, body, description: body, revision: old?.revision, source: 'user-declaration' });
	}
}
