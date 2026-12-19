import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'spectra-verify-'));
const run = (command, cwd = temp) => execSync(command, {
	cwd, stdio: 'inherit', env: { ...process.env, SPECTRA_HOME: join(temp, 'state') },
});

try {
	run('bun run build', root);
	// Stage the publishable files outside the checkout. Never rewrite workspace manifests.
	const packages = ['ai', 'agent', 'app', 'code'];
	const manifests = packages.map(name => JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')));
	const versions = new Map(manifests.map(pkg => [pkg.name, pkg.version]));
	const tarballs = packages.map((name, i) => {
		const source = join(root, 'packages', name);
		const stage = join(temp, name);
		mkdirSync(stage);
		const pkg = manifests[i];
		for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
			for (const [key, value] of Object.entries(pkg[section] ?? {})) {
				if (!value.startsWith('workspace:')) continue;
				if (!versions.has(key)) throw new Error('Missing workspace package ' + key);
				pkg[section][key] = '^' + versions.get(key);
			}
		}
		writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2));
		for (const file of [...pkg.files, 'README.md', 'LICENSE']) {
			if (existsSync(join(source, file))) cpSync(join(source, file), join(stage, file), { recursive: true });
		}
		const [pack] = JSON.parse(execSync('npm pack --json --pack-destination ..', { cwd: stage, encoding: 'utf8' }));
		console.log(pkg.name, pack.size, 'packed bytes,', pack.unpackedSize, 'unpacked bytes');
		return './' + pack.filename;
	});
	writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
	const install = 'npm install --no-audit --no-fund --prefer-online --legacy-peer-deps --ignore-scripts ';
	run(install + tarballs.slice(0, 2).join(' ') + ' zod@3');
	cpSync(join(root, 'scripts/sdk-consumer.mjs'), join(temp, 'verify.mjs'));
	run('node verify.mjs');
	const examples = [...readFileSync(join(root, 'SDK.md'), 'utf8').matchAll(/^```ts\r?\n([\s\S]*?)^```/gm)];
	if (examples.length < 2) throw new Error('Missing SDK examples');
	const files = examples.map(([, source], index) => {
		const file = 'example-' + index + '.ts';
		writeFileSync(join(temp, file), source);
		return file;
	});
	const tsc = join(root, 'packages/agent/node_modules/typescript/bin/tsc');
	run('node "' + tsc + '" --noEmit --skipLibCheck --strict --target es2022 --module nodenext ' + files.join(' '));
	run(install + tarballs.join(' '));
	run(`node --input-type=module -e "import {SessionManager} from '@mohanscodex/spectra-app'; import {loadConfig,SessionStore} from '@mohanscodex/spectra-code'; new SessionManager({model:'anthropic/claude-3-haiku-20240307'}); if ([loadConfig,SessionStore].some(v => typeof v !== 'function')) throw Error('Invalid exports')"`);
	cpSync(join(root, 'scripts/app-consumer.mjs'), join(temp, 'app-verify.mjs'));
	run('node app-verify.mjs');
	if (existsSync(join(temp, 'state', 'jobs.db'))) throw new Error('Package import opened the job store');
	console.log('All package imports passed');
} finally {
	rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
