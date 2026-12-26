// `bun build.ts` (or `bun run build`): compiles `standalone.ts` together with embedded `sharp`
// native libraries and fonts into a single self-contained platform binary under `dist/`.
// Pass `--archive` to also write the release zip and update fragment, or `--aot` / `--trim` to
// opt into Bun's experimental size/startup flags.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { build } from 'gpuix-svelte/build';

if (!process.versions.bun) {
	throw new Error('Kilo build requires Bun (>= 1.5.0). Run `bun run build` instead.');
}

type CollectedAsset = {
	importPath: string;
	relativePath: string;
	fullPath: string;
	executable: boolean;
};

const NATIVE_EXT_RE = /\.(node|dll|dylib)$|\.so(\.\d+)*$/i;
const GENERATED_ASSETS_FILE = path.resolve('.native-assets.ts');
const GENERATED_ENTRY_FILE = path.resolve('.standalone-build.ts');

const currentPlatform = process.platform;
const currentArch = process.arch;
const target = `${currentPlatform}-${currentArch}`;

function isTargetSharpPackage(name: string): boolean {
	if (!name.startsWith('sharp-') || !name.endsWith(`-${currentArch}`)) return false;
	return name.includes(`-${currentPlatform}-`) || name.includes(`-${currentPlatform}musl-`);
}

function collectFiles(rootDir: string, dir: string, results: string[] = []): string[] {
	if (!existsSync(dir)) return results;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		let isDir = false;
		let isFile = false;
		try {
			const stat = statSync(fullPath);
			isDir = stat.isDirectory();
			isFile = stat.isFile();
		} catch {
			continue;
		}
		if (isDir) {
			collectFiles(rootDir, fullPath, results);
		} else if (isFile && NATIVE_EXT_RE.test(entry.name)) {
			results.push(path.relative(rootDir, fullPath).replaceAll('\\', '/'));
		}
	}
	return results;
}

function collectNativeAssets(includeSharp: boolean): CollectedAsset[] {
	const assets: CollectedAsset[] = [];
	if (includeSharp) {
		const imgDir = path.resolve('node_modules', '@img');
		if (!existsSync(imgDir)) {
			throw new Error(`Missing sharp native directory: ${imgDir}`);
		}

		for (const entry of readdirSync(imgDir, { withFileTypes: true })) {
			if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
			if (!isTargetSharpPackage(entry.name)) continue;

			const libDir = path.join(imgDir, entry.name, 'lib');
			for (const relUnderLib of collectFiles(libDir, libDir)) {
				const rel = `node_modules/@img/${entry.name}/lib/${relUnderLib}`;
				assets.push({
					importPath: `./${rel}`,
					relativePath: rel,
					fullPath: path.resolve(rel),
					executable: !relUnderLib.toLowerCase().endsWith('.dll')
				});
			}
		}

		const hasNodeAddon = assets.some((asset) => asset.relativePath.endsWith('.node'));
		const hasLibvips = assets.some((asset) =>
			path.basename(asset.relativePath).toLowerCase().includes('vips')
		);
		if (!hasNodeAddon || !hasLibvips) {
			throw new Error(
				`Incomplete sharp prebuild for ${target}: nodeAddon=${hasNodeAddon}, libvips=${hasLibvips}`
			);
		}
	}

	const fontsDir = path.resolve('assets', 'fonts');
	if (existsSync(fontsDir)) {
		for (const entry of readdirSync(fontsDir, { withFileTypes: true })) {
			if (!entry.isFile() || !/\.(otf|ttf)$/i.test(entry.name)) continue;
			const rel = `fonts/${entry.name}`;
			assets.push({
				importPath: `./assets/fonts/${entry.name}`,
				relativePath: rel,
				fullPath: path.join(fontsDir, entry.name),
				executable: false
			});
		}
	}

	assets.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	return assets;
}

async function computeFingerprint(assets: CollectedAsset[]): Promise<string> {
	const hash = new Bun.CryptoHasher('sha256');
	for (const asset of assets) {
		const bytes = await Bun.file(asset.fullPath).bytes();
		hash.update(asset.relativePath);
		hash.update('\0');
		hash.update(String(bytes.length));
		hash.update('\0');
		hash.update(bytes);
	}
	return hash.digest('hex').slice(0, 16);
}

const aot = Bun.argv.includes('--aot');
const trim = Bun.argv.includes('--trim');
const archive = Bun.argv.includes('--archive');

if (trim && !aot) {
	throw new Error(
		'`--trim` requires `--aot` with Bun 1.5 + gpuix-svelte. Run `bun build.ts --aot --trim`.'
	);
}

// Under Bun 1.5 `--aot`, constant `require()` paths bypass `Module.prototype.require` and Bun
// auto-embeds `sharp`'s `.node` addon and sibling libraries. Re-importing the same `.node` file
// `with { type: 'file' }` collides with AOT module resolution and crashes at startup.
const collected = collectNativeAssets(!aot);
const fingerprint = await computeFingerprint(collected);

const importLines = collected.map(
	(asset, index) =>
		`import asset${index} from ${JSON.stringify(asset.importPath)} with { type: 'file' };`
);
const assetEntries = collected.map(
	(asset, index) =>
		`\t\t{ relativePath: ${JSON.stringify(asset.relativePath)}, assetPath: asset${index}, executable: ${asset.executable} }`
);

const generatedAssetsSource = [
	"import { registerEmbeddedNatives } from './src/platform/native-runtime.ts';",
	...importLines,
	'',
	'registerEmbeddedNatives({',
	`\tfingerprint: ${JSON.stringify(fingerprint)},`,
	'\tassets: [',
	assetEntries.join(',\n'),
	'\t]',
	'});',
	''
].join('\n');

const standaloneSource = await Bun.file(path.resolve('standalone.ts')).text();
const generatedEntrySource = `import './.native-assets.ts';\n${standaloneSource}`;

await Bun.write(GENERATED_ASSETS_FILE, generatedAssetsSource);
await Bun.write(GENERATED_ENTRY_FILE, generatedEntrySource);

try {
	const result = await build({
		entry: GENERATED_ENTRY_FILE,
		archive,
		aot,
		trim
	});

	console.log(
		JSON.stringify(
			{
				output: result.output,
				binary: result.binary,
				archive: result.archive ?? null,
				fragment: result.fragment ?? null,
				fingerprint,
				embeddedAssets: collected.map((asset) => asset.relativePath)
			},
			null,
			2
		)
	);
} finally {
	rmSync(GENERATED_ASSETS_FILE, { force: true });
	rmSync(GENERATED_ENTRY_FILE, { force: true });
}
