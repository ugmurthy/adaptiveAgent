import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { integrity, packageDirectories, registry, registryMetadata, releaseTag, repository, root, run, version } from './release-common.js';

const npmDir = resolve(process.env.ADAPTIVE_AGENT_NPM_DIR ?? resolve(root, 'dist/npm'));
const releaseDir = resolve(process.env.ADAPTIVE_AGENT_RELEASE_DIR ?? resolve(root, 'dist/release'));
const bundleDir = resolve(process.env.ADAPTIVE_AGENT_BUNDLE_DIR ?? resolve(root, 'dist/npm-tarballs'));
const manifestPath = resolve(bundleDir, 'release-manifest.json');
const tag = releaseTag();
const names = packageDirectories.map((directory) => `@adaptive-agent/${directory}`);
const assetNames = ['darwin-arm64', 'linux-arm64', 'linux-x64', 'windows-x64'].flatMap((target) =>
  ['', '-runtime'].map((suffix) => `adaptive-agent${suffix}-${tag}-${target}.${target === 'windows-x64' ? 'zip' : 'tar.gz'}`),
).concat(['install.sh', 'install.ps1', 'checksums.txt']);

interface ReleaseManifest {
  version: string;
  tag: string;
  commit: string;
  assets: Record<string, string>;
  packages: { name: string; filename: string; integrity: string }[];
}

function checkEnvironment(): void {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF_TYPE !== 'tag') {
    throw new Error('Publishing is allowed only from this repository\'s GitHub Actions release tag workflow. Use bun run release locally.');
  }
  if (process.env.NPM_TRUSTED_PUBLISHING_READY !== 'true') throw new Error('Configure trusted publishing for all five npm packages, then set the GitHub variable NPM_TRUSTED_PUBLISHING_READY=true. See RELEASING.md.');
  if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error('Missing GitHub OIDC credentials. Grant the release job id-token: write.');
  if (process.env.NODE_AUTH_TOKEN || process.env.NPM_TOKEN) throw new Error('Unset NODE_AUTH_TOKEN and NPM_TOKEN: this release uses npm trusted publishing, without a token fallback.');
  const node = run(['node', '--version'], { capture: true }).replace(/^v/, '');
  const npm = run(['npm', '--version'], { capture: true });
  if (Bun.semver.order(node, '22.14.0') < 0 || Bun.semver.order(npm, '11.21.0') < 0) throw new Error('Trusted publishing and dist-tag promotion require Node >=22.14 and npm >=11.21. Use the pinned workflow versions.');
  if (run(['git', 'rev-parse', `${tag}^{commit}`], { capture: true }) !== run(['git', 'rev-parse', 'HEAD'], { capture: true })) throw new Error('Release tag does not point to the checked-out commit.');
  console.log(`Release preflight passed for ${tag}. npm publisher permissions are proven only by an actual publish.`);
}

function validatePackages(): void {
  for (const [index, directory] of packageDirectories.entries()) {
    const path = resolve(npmDir, directory);
    const manifest = JSON.parse(readFileSync(resolve(path, 'package.json'), 'utf8'));
    if (manifest.name !== names[index] || manifest.version !== version || manifest.repository?.url !== `git+https://github.com/${repository}.git`) throw new Error(`Package name, version, or repository mismatch in ${directory}. Rebuild npm packages.`);
    if (directory === 'cli') {
      const expected = Object.fromEntries(names.slice(0, -1).map((name) => [name, version]));
      if (JSON.stringify(Object.entries(manifest.optionalDependencies ?? {}).sort()) !== JSON.stringify(Object.entries(expected).sort())) throw new Error('Wrapper must depend on exactly the four supported platform packages at the release version.');
      for (const command of ['adaptive-agent', 'trace-session']) {
        const wrapper = readFileSync(resolve(path, 'bin', `${command}.js`), 'utf8');
        if (wrapper.includes('__') || wrapper.includes('darwin-x64')) throw new Error(`Invalid platform references in ${command} wrapper.`);
      }
    } else {
      const [, os, cpu] = directory.split('-');
      if (JSON.stringify(manifest.os) !== JSON.stringify([os]) || JSON.stringify(manifest.cpu) !== JSON.stringify([cpu])) throw new Error(`Wrong OS/CPU in ${directory}.`);
      for (const command of ['adaptive-agent', 'trace-session']) readFileSync(resolve(path, 'bin', `${command}${os === 'win32' ? '.exe' : ''}`));
    }
  }
}

function assetIntegrities(): Record<string, string> {
  const checksums = new Map<string, string>();
  for (const line of readFileSync(resolve(releaseDir, 'checksums.txt'), 'utf8').trim().split('\n')) {
    const match = /^([a-f0-9]{64})\s+\*?([^/\\]+)$/.exec(line);
    if (!match || checksums.has(match[2]!)) throw new Error('Malformed or duplicate release checksum.');
    checksums.set(match[2]!, match[1]!);
  }
  const result: Record<string, string> = {};
  for (const name of assetNames) {
    const data = readFileSync(resolve(releaseDir, name));
    if (name !== 'checksums.txt' && checksums.get(name) !== createHash('sha256').update(data).digest('hex')) throw new Error(`Missing or incorrect checksum for ${name}.`);
    result[name] = integrity(data);
  }
  if (checksums.size !== assetNames.length - 1) throw new Error('Release checksums must cover exactly the supported assets.');
  return result;
}

function prepare(): void {
  validatePackages();
  const assets = assetIntegrities();
  mkdirSync(bundleDir, { recursive: true });
  const packages = packageDirectories.map((directory, index) => {
    const [packed] = JSON.parse(run(['npm', 'pack', resolve(npmDir, directory), '--ignore-scripts', '--json', '--pack-destination', bundleDir], { capture: true }));
    if (basename(packed.filename) !== packed.filename) throw new Error('Unexpected npm tarball filename.');
    return { name: names[index]!, filename: packed.filename as string, integrity: integrity(readFileSync(resolve(bundleDir, packed.filename))) };
  });
  const manifest: ReleaseManifest = { version, tag, commit: run(['git', 'rev-parse', 'HEAD'], { capture: true }), assets, packages };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Prepared five immutable npm tarballs and ${assetNames.length} release assets for ${tag}.`);
}

function validateBundle(): ReleaseManifest {
  const manifest: ReleaseManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.version !== version || manifest.tag !== tag || manifest.commit !== run(['git', 'rev-parse', 'HEAD'], { capture: true })) throw new Error('Retained release artifacts belong to a different version or source commit.');
  if (JSON.stringify(Object.keys(manifest.assets).sort()) !== JSON.stringify([...assetNames].sort()) || JSON.stringify(manifest.assets) !== JSON.stringify(assetIntegrities())) throw new Error('Retained release assets changed. Refusing to publish.');
  if (JSON.stringify(manifest.packages.map((item) => item.name)) !== JSON.stringify(names)) throw new Error('Retained bundle must contain exactly the five supported npm packages, platforms first.');
  for (const item of manifest.packages) {
    if (basename(item.filename) !== item.filename || integrity(readFileSync(resolve(bundleDir, item.filename))) !== item.integrity) throw new Error(`Retained tarball changed: ${item.name}.`);
  }
  return manifest;
}

async function verifyPublished(item: ReleaseManifest['packages'][number], wait: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < (wait ? 8 : 1); attempt++) {
    const metadata = await registryMetadata(item.name, version);
    if (metadata) {
      if ((metadata.dist as { integrity?: string } | undefined)?.integrity !== item.integrity) throw new Error(`Published ${item.name}@${version} differs from the retained tarball. Never overwrite or rebuild this version; investigate before releasing a new version.`);
      return true;
    }
    if (wait && attempt < 7) await Bun.sleep(5000);
  }
  if (wait) throw new Error(`${item.name}@${version} is not visible on npm yet. Resume this release with the retained artifacts.`);
  return false;
}

async function publish(): Promise<void> {
  checkEnvironment();
  const manifest = validateBundle();
  // Check every existing version before making any write, including retries.
  const existing = await Promise.all(manifest.packages.map((item) => verifyPublished(item, false)));
  for (const [index, item] of manifest.packages.entries()) {
    if (!existing[index]) run(['npm', 'publish', resolve(bundleDir, item.filename), '--access', 'public', '--tag', `release-${version.replaceAll('.', '-')}`, '--registry', registry]);
    await verifyPublished(item, true);
  }
  // Nothing reaches latest/preview until every exact platform version is visible.
  const channel = version.includes('-') ? 'preview' : 'latest';
  for (const item of manifest.packages) {
    const metadata = await registryMetadata(item.name);
    const current = (metadata?.['dist-tags'] as Record<string, string> | undefined)?.[channel];
    if (current && Bun.semver.order(current, version) > 0) throw new Error(`Refusing to move ${item.name}'s ${channel} backward from ${current} to ${version}.`);
  }
  for (const item of manifest.packages) run(['npm', 'dist-tag', 'add', `${item.name}@${version}`, channel, '--registry', registry]);
  for (const item of manifest.packages) {
    const metadata = await registryMetadata(item.name);
    if ((metadata?.['dist-tags'] as Record<string, string> | undefined)?.[channel] !== version) throw new Error(`${item.name}'s ${channel} promotion is not visible. Resume this release.`);
  }
  console.log(`All five npm packages verified and promoted to ${channel} at ${version}.`);
}

try {
  switch (process.argv[2]) {
    case '--check': checkEnvironment(); break;
    case '--prepare': prepare(); break;
    case '--validate': validateBundle(); console.log(`Retained artifacts verified for ${tag}.`); break;
    case undefined: await publish(); break;
    default: throw new Error('Usage: bun scripts/publish-npm-packages.ts [--check|--prepare|--validate]');
  }
} catch (error) {
  console.error(`release: ${(error as Error).message}`);
  process.exit(1);
}
