#!/usr/bin/env bun
/**
 * Headless-only Spectra executable for benchmark containers.
 *
 * The normal CLI also imports the TUI and its platform-native renderer. The
 * benchmark adapter only needs `spectra run`, so this entrypoint exposes the
 * same headless runtime without pulling desktop dependencies into the Linux
 * binary. It loads public model pricing before honoring `--max-cost`, because
 * the headless runtime otherwise conservatively rejects unpriced providers.
 */

import { loadPricingFromModelsDev } from '../../packages/ai/src/index.js';
import { runHeadlessCli } from '../../packages/code/src/runtime/headless.js';

interface ParsedRunArgs {
	input: string;
	workspace?: string;
	agent?: string;
	model?: string;
	reasoningEffort?: string;
	maxTimeMs?: number;
	maxTurns?: number;
	maxCostUsd?: number;
	sessionId?: string;
	format: 'text' | 'jsonl';
}

function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(2);
}

function parseArgs(argv: string[]): ParsedRunArgs {
	if (argv[0] !== 'run') fail('Usage: spectra run [options] [input]');
	const result: ParsedRunArgs = { input: '', format: 'text' };
	const positional: string[] = [];
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		const readValue = () => {
			const value = argv[++i];
			if (value === undefined) fail(`Missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case '--workspace': result.workspace = readValue(); break;
			case '--agent': result.agent = readValue(); break;
			case '--model': result.model = readValue(); break;
			case '--reasoning-effort': result.reasoningEffort = readValue(); break;
			case '--max-time': result.maxTimeMs = Number(readValue()) * 1000; break;
			case '--max-time-ms': result.maxTimeMs = Number(readValue()); break;
			case '--max-turns': result.maxTurns = Number(readValue()); break;
			case '--max-cost': result.maxCostUsd = Number(readValue()); break;
			case '--resume': result.sessionId = readValue(); break;
			case '--jsonl': result.format = 'jsonl'; break;
			default:
				if (arg.startsWith('-')) fail(`Unknown option: ${arg}`);
				positional.push(arg);
		}
	}
	result.input = positional.join(' ');
	return result;
}

async function main(): Promise<void> {
	const parsed = parseArgs(process.argv.slice(2));
	if (parsed.maxCostUsd !== undefined) {
		await loadPricingFromModelsDev();
	}
	process.exitCode = await runHeadlessCli({
		input: parsed.input,
		workspace: parsed.workspace,
		agent: parsed.agent,
		model: parsed.model,
		reasoningEffort: parsed.reasoningEffort,
		maxTurns: parsed.maxTurns,
		maxCost: parsed.maxCostUsd,
		maxTimeMs: parsed.maxTimeMs,
		sessionId: parsed.sessionId,
		format: parsed.format,
	});
}

await main();
