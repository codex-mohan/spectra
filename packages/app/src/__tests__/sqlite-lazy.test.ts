import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.doUnmock('better-sqlite3');
});

describe('optional SQLite dependency', () => {
	it('imports the package root without loading better-sqlite3', async () => {
		vi.doMock('better-sqlite3', () => {
			throw new Error('better-sqlite3 was loaded eagerly');
		});

		await expect(import('../index.js')).resolves.toBeDefined();
	});
});
