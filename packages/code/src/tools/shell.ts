import { z } from 'zod';
import type { ToolResult } from '@mohanscodex/spectra-agent';
import type { SpectraTool, ToolContext } from './types.js';
import { spawn, type ChildProcess } from 'child_process';
import { getPlatformInfo } from '../utils/platform.js';
import { tmpdir } from 'os';
import { join, resolve as resolvePath } from 'path';
import { writeFileSync, mkdirSync, existsSync } from 'fs';

const DEFAULT_TIMEOUT = 30 * 60 * 1000;
const MAX_OUTPUT_LINES = 3000;
const MAX_OUTPUT_BYTES = 50 * 1024;
const SIGKILL_GRACE_MS = 200;
const UPDATE_MIN_INTERVAL_MS = 100;
const PREVIEW_BYTES = 30_000;

interface ShellDetails {
	exitCode: number;
	command: string;
	truncated?: boolean;
	outputPath?: string;
	wallTimeMs?: number;
	timeoutMs?: number;
}

function killProcess(pid: number): Promise<void> {
	return new Promise<void>((resolve) => {
		if (process.platform === 'win32') {
			const killer = spawn('taskkill', ['/pid', String(pid), '/f', '/t'], {
				stdio: 'ignore',
				windowsHide: true,
			});
			killer.once('exit', () => resolve());
			killer.once('error', () => resolve());
			return;
		}

		try {
			process.kill(-pid, 'SIGTERM');
		} catch {
			// process already gone
		}

		const timer = setTimeout(() => {
			try {
				process.kill(-pid, 'SIGKILL');
			} catch {
				// process already gone
			}
			resolve();
		}, SIGKILL_GRACE_MS);
		timer.unref();
	});
}

function tailText(text: string, maxLines: number, maxBytes: number): { text: string; cut: boolean } {
	const lines = text.split('\n');
	if (lines.length <= maxLines && Buffer.byteLength(text, 'utf-8') <= maxBytes) {
		return { text, cut: false };
	}

	const out: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
		const size = Buffer.byteLength(lines[i], 'utf-8') + (out.length > 0 ? 1 : 0);
		if (bytes + size > maxBytes) {
			if (out.length === 0) {
				const buf = Buffer.from(lines[i], 'utf-8');
				let start = Math.max(0, buf.length - maxBytes);
				while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
				out.unshift(buf.subarray(start).toString('utf-8'));
			}
			break;
		}
		out.unshift(lines[i]);
		bytes += size;
	}
	return { text: out.join('\n'), cut: true };
}

function previewText(text: string): string {
	if (text.length <= PREVIEW_BYTES) return text;
	return '...\n\n' + text.slice(-PREVIEW_BYTES);
}

function truncationDir(): string {
	const dir = join(tmpdir(), 'spectra-truncation');
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

export function createShellTool(cwd: string = process.cwd()): SpectraTool {
	return {
		name: 'bash',
		capabilities: { reads: true, writes: true },
		streaming: { arguments: true, output: true },
		description: `Execute shell commands on the user's system.
Supports any command available in the system shell.
Output streams in realtime while the command runs.
Returns stdout, stderr, exit code. Long output is truncated with the full content saved to a temp file.
Be careful with destructive commands — seek permission for rm -rf, sudo, etc.`,
		displayName: (args: { command: string }) => args.command.split('\n')[0].slice(0, 60),
		parameters: z.object({
			command: z.string().describe('The shell command to execute'),
			description: z.string().optional().describe('Brief description of what this command does'),
			timeout: z.number().optional().describe('Timeout in milliseconds (default: 30 min, max: 60 min)'),
			workdir: z.string().optional().describe('Working directory for the command'),
		}),
		execute: async ({ command, description, timeout, workdir }, ctx: ToolContext) => {
			return new Promise<ToolResult<ShellDetails>>((resolve) => {
				const info = getPlatformInfo();
				const isWindows = info.os === 'windows';
				const shell = info.shell;
				const isPwsh = /^pwsh(\.exe)?$/i.test(shell) || /^powershell(\.exe)?$/i.test(shell);
				const effectiveTimeout = Math.min(timeout ?? DEFAULT_TIMEOUT, 60 * 60 * 1000);
				const startTime = Date.now();
				ctx.signal?.throwIfAborted();
				const onUpdate = ctx.onUpdate;


				let proc: ChildProcess;
				if (isWindows) {
					const winShell = isPwsh ? shell : 'powershell.exe';
					proc = spawn(winShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
						cwd: workdir ? resolvePath(cwd, workdir) : cwd,
						env: process.env as Record<string, string>,
						stdio: ['ignore', 'pipe', 'pipe'],
						windowsHide: true,
						detached: false,
					});
				} else {
					proc = spawn(command, [], {
						cwd: workdir ? resolvePath(cwd, workdir) : cwd,
						env: process.env as Record<string, string>,
						stdio: ['ignore', 'pipe', 'pipe'],
						shell: true,
						detached: true,
					});
				}

				let stdout = '';
				let stderr = '';
				let killed = false;
				let resolved = false;
				let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
				let lastUpdate = 0;
				let updateTimer: ReturnType<typeof setTimeout> | undefined;

				const finalize = (result: ToolResult<ShellDetails>) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(updateTimer);
					if (forceKillTimer) clearTimeout(forceKillTimer);
					if (result.details) {
						const wallTimeMs = Date.now() - startTime;
						result.details.wallTimeMs = wallTimeMs;
						result.details.timeoutMs = effectiveTimeout;
					}
					resolve(result);
				};

				const kill = () => {
					if (killed) return;
					killed = true;
					clearTimeout(updateTimer);
					if (!proc.pid) return;
					killProcess(proc.pid);

					forceKillTimer = setTimeout(() => {
						// If the process still hasn't exited after grace, force-resolve
						if (!resolved && proc.exitCode === null && proc.signalCode === null) {
							try {
								proc.kill('SIGKILL');
							} catch {
								/* ignore */
							}
						}
						// Give a bit more time for the exit event to fire
						setTimeout(() => {
							if (!resolved) {
								const combined = `${stdout}${stderr ? '\n' + stderr : ''}`;
								const notice = `Shell tool terminated command after exceeding timeout ${effectiveTimeout} ms.\nIf this command is expected to take longer, retry with a larger timeout value.`;
								const textBudget = Math.max(0, MAX_OUTPUT_BYTES - Buffer.byteLength(notice, 'utf8') - 2);
								const truncated = tailText(combined, MAX_OUTPUT_LINES, textBudget);
								finalize({
									content: [
										{
											type: 'text',
											text: [
												truncated.text,
												notice,
											].filter(Boolean).join('\n\n'),
										},
									],
									details: { exitCode: -1, command, truncated: truncated.cut },
									isError: true,
								});
							}
						}, 500);
					}, 3100);
				};

				// Timeout
				const timeoutId = setTimeout(() => kill(), effectiveTimeout);

				// Abort signal
				if (ctx.signal) {
					if (ctx.signal.aborted) {
						kill();
					} else {
						ctx.signal.addEventListener('abort', kill, { once: true });
					}
				}

				const publish = () => {
					updateTimer = undefined;
					if (!onUpdate || resolved || killed) return;
					lastUpdate = Date.now();
					onUpdate({
						content: [{ type: 'text', text: previewText(stdout + (stderr ? '\n' + stderr : '')) }],
						details: { exitCode: 0, command },
					});
				};
				const scheduleUpdate = () => {
					if (!onUpdate || updateTimer || resolved || killed) return;
					const remaining = UPDATE_MIN_INTERVAL_MS - (Date.now() - lastUpdate);
					if (remaining <= 0) publish();
					else updateTimer = setTimeout(publish, remaining);
				};
				proc.stdout?.on('data', (chunk: Buffer) => {
					stdout += chunk.toString('utf-8');
					scheduleUpdate();
				});
				proc.stderr?.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf-8');
					scheduleUpdate();
				});

				proc.once('exit', (code, signal) => {
					clearTimeout(timeoutId);
					if (ctx.signal) {
						ctx.signal.removeEventListener('abort', kill);
					}

					if (onUpdate && !killed && !resolved) {
						const combined = stdout + (stderr ? '\n' + stderr : '');
						onUpdate({
							content: [{ type: 'text', text: previewText(combined) }],
							details: { exitCode: code ?? (signal ? 1 : 0), command },
						});
					}

					const exitCode = code ?? (signal ? 1 : 0);
					let output = stdout;
					if (stderr) output = output ? `${output}\n${stderr}` : stderr;

					const truncated = tailText(output, MAX_OUTPUT_LINES, MAX_OUTPUT_BYTES);
					let finalText = truncated.text || '(no output)';

					if (truncated.cut) {
						const dir = truncationDir();
						const outputPath = join(dir, `shell_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
						writeFileSync(outputPath, output, 'utf-8');
						const prefix = `...output truncated...\n\nFull output saved to: ${outputPath}\n\n`;
						const remaining = Math.max(0, MAX_OUTPUT_BYTES - Buffer.byteLength(prefix, 'utf8'));
						const bounded = tailText(truncated.text, MAX_OUTPUT_LINES, remaining);
						finalText = prefix + bounded.text;
						finalize({
							content: [{ type: 'text', text: finalText }],
							details: { exitCode, command, truncated: true, outputPath },
							isError: exitCode !== 0,
						});
					} else {
						finalize({
							content: [{ type: 'text', text: finalText }],
							details: { exitCode, command, truncated: false },
							isError: exitCode !== 0,
						});
					}
				});

				proc.once('error', (err) => {
					clearTimeout(timeoutId);
					if (ctx.signal) {
						ctx.signal.removeEventListener('abort', kill);
					}

					const msg = err.message || '';
					const prefix = `Command failed: ${command}\n`;
					const prefixCr = `Command failed: ${command}\r\n`;
					let clean = msg.startsWith(prefix)
						? msg.slice(prefix.length)
						: msg.startsWith(prefixCr)
							? msg.slice(prefixCr.length)
							: msg;

					finalize({
						content: [{ type: 'text', text: clean }],
						details: { exitCode: 1, command },
						isError: true,
					});
				});
			});
		},
	};
}
export const shellTool: SpectraTool = createShellTool();
