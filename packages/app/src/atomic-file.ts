import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';

const TRANSIENT_REPLACE_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function replaceWithRetry(temp: string, destination: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			await rename(temp, destination);
			return;
		} catch (error) {
			lastError = error;
			const code = (error as NodeJS.ErrnoException).code;
			if (!code || !TRANSIENT_REPLACE_ERRORS.has(code)) throw error;
			if (attempt < 4) await delay(10 * 2 ** attempt);
		}
	}
	throw lastError;
}

/** Write one JSON file atomically and durably, retrying transient Windows replace locks. */
export async function writeJsonFileAtomic(path: string, value: unknown, mode = 0o600): Promise<void> {
	const text = JSON.stringify(value);
	if (text === undefined) throw new TypeError('Atomic JSON value must be serializable');
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const handle = await open(temp, 'wx', mode);
		try {
			await handle.writeFile(text, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await replaceWithRetry(temp, path);
	} finally {
		await unlink(temp).catch(error => {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		});
	}
}
