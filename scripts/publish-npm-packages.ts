import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { integrity, packageDirectories, registry, registryMetadata, releaseAssetNames, releaseTag, repository, root, run, version } from './release-common.js';

const npmDir = resolve(process.env.ADAPTIVE_AGENT_NPM_DIR ?? resolve(root, 'dist/npm'));
const releaseDir = resolve(process.env.ADAPTIVE_AGENT_RELEASE_DIR ?? resolve(root, 'dist/release'));
const bundleDir = resolve(process.env.ADAPTIVE_AGENT_BUNDLE_DIR ?? resolve(root, 'dist/npm-tarballs'));
const manifestPath = resolve(bundleDir, 'release-manifest.json');
const tag = releaseTag();
const names = packageDirectories.map((directory) => `@adaptive-agent/${directory}`);
const assetNames = releaseAssetNames(tag);
// Only the explicit local npm calls receive this credential, never tests or gh.
const authToken = process.env.NODE_AUTH_TOKEN;
const legacyToken = process.env.NPM_TOKEN;
delete process.env.NODE_AUTH_TOKEN;
delete process.env.NPM_TOKEN;

interface ReleaseManifest {
  version: string;
  tag: string;
  commit: string;
  assets: Record<string, string>;
  packages: { name: string; filename: string; integrity: string }[];
  macosSmoke?: { archive: string; runtime: string; nativePackage: string; wrapper: string };
}

function localNpm(args: string[]): void {
  const scratch = resolve(root, '.amp/in/orb-backup');
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(resolve(scratch, 'npm-auth-'));
  const config = resolve(directory, '.npmrc');
  // The file contains a reference, not the token itself.
  writeFileSync(config, '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n', { mode: 0o600 });
  try {
    run(['npm', ...args, '--registry', registry, '--userconfig', config], {
      cwd: directory, capture: true,
      env: { ...process.env, NODE_AUTH_TOKEN: authToken, NPM_CONFIG_PROVENANCE: 'false' },
    });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function checkEnvironment(local = false): void {
  const node = run(['node', '--version'], { capture: true }).replace(/^v/, '');
  const npm = run(['npm', '--version'], { capture: true });
  if (Bun.semver.order(node, '22.14.0') < 0 || !npm.startsWith('11.') || Bun.semver.order(npm, '11.21.0') < 0) throw new Error('Use Node >=22.14 and npm 11.21.x or newer npm 11.x for this release.');
  if (local) {
    if (process.env.GITHUB_ACTIONS === 'true' || process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Local release requires a native Apple Silicon Mac, outside GitHub Actions.');
    if (!Bun.semver.satisfies(Bun.version, '>=1.3.10 <2.0.0')) throw new Error(`Local release requires stable Bun >=1.3.10 and <2.0.0; found ${Bun.version}. GitHub CI uses a separate pinned version.`);
    if (!authToken) throw new Error('Set NODE_AUTH_TOKEN locally to an npm granular write token for @adaptive-agent/cli-darwin-arm64. It is never uploaded to GitHub.');
    localNpm(['whoami']);
    console.log('Local npm authentication passed. Package write permission is proven only by an actual publish.');
    return;
  }
  const recovery = process.env.ADAPTIVE_AGENT_RECOVERY_TAG;
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== repository || !recovery && process.env.GITHUB_REF_TYPE !== 'tag') {
    throw new Error('Publishing is allowed only from this repository\'s GitHub Actions release tag workflow. Use bun run release locally.');
  }
  if (recovery) {
    const branch = process.env.ADAPTIVE_AGENT_RECOVERY_BRANCH;
    const tooling = process.env.ADAPTIVE_AGENT_RELEASE_TOOLING_COMMIT;
    if (!branch || !tooling || !/^[a-f0-9]{40}$/.test(tooling) || process.env.GITHUB_SHA !== tooling ||
      process.env.GITHUB_REF !== `refs/heads/${branch}` || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      process.env.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/release.yml@refs/heads/${branch}` ||
      run(['git', 'rev-parse', 'HEAD'], { cwd: resolve(import.meta.dir, '..'), capture: true }) !== tooling) {
      throw new Error('Recovery requires the pinned release.yml tooling commit dispatched from the repository default branch.');
    }
    if (!/^[a-f0-9]{64}$/.test(process.env.ADAPTIVE_AGENT_BUNDLE_SHA256 ?? '')) throw new Error('Recovery requires the pinned bundle SHA-256.');
  }
  if (process.env.NPM_TRUSTED_PUBLISHING_READY !== 'true') throw new Error('Configure trusted publishing for the four GitHub-managed npm packages, then set the GitHub variable NPM_TRUSTED_PUBLISHING_READY=true. See RELEASING.md.');
  if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error('Missing GitHub OIDC credentials. Grant the release job id-token: write.');
  if (authToken || legacyToken) throw new Error('Unset NODE_AUTH_TOKEN and NPM_TOKEN in GitHub: CI uses npm trusted publishing, without a token fallback.');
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

function macosEvidence(manifest: ReleaseManifest): NonNullable<ReleaseManifest['macosSmoke']> {
  return {
    archive: manifest.assets[`adaptive-agent-${tag}-darwin-arm64.tar.gz`]!,
    runtime: manifest.assets[`adaptive-agent-runtime-${tag}-darwin-arm64.tar.gz`]!,
    nativePackage: manifest.packages[0]!.integrity,
    wrapper: manifest.packages.at(-1)!.integrity,
  };
}

function requireMacosSmoke(manifest: ReleaseManifest): void {
  if (JSON.stringify(manifest.macosSmoke) !== JSON.stringify(macosEvidence(manifest))) throw new Error('Missing or stale local macOS archive/runtime/npm smoke evidence. Run the local release command on your Mac.');
}

async function verifyPublished(item: ReleaseManifest['packages'][number]): Promise<boolean> {
  const metadata = await registryMetadata(item.name, version);
  if (!metadata) return false;
  if ((metadata.dist as { integrity?: string } | undefined)?.integrity !== item.integrity) throw new Error(`Published ${item.name}@${version} differs from the retained tarball. Never overwrite or rebuild this version; investigate before releasing a new version.`);
  return true;
}

async function publish(local = false, promote = false): Promise<void> {
  checkEnvironment(local);
  const manifest = validateBundle();
  requireMacosSmoke(manifest);
  // Check every existing version before making any write, including retries.
  const existing = await Promise.all(manifest.packages.map((item) => verifyPublished(item)));
  if (!local && !existing[0]) throw new Error('The macOS package must already be published locally with matching integrity. CI never publishes it.');
  if (promote) {
    if (!existing.every(Boolean)) throw new Error('Every exact npm package must exist before macOS promotion.');
    const runId = process.env.ADAPTIVE_AGENT_RELEASE_RUN_ID;
    if (!runId || !/^\d+$/.test(runId)) throw new Error('macOS promotion requires the successful GitHub release run ID.');
    const recovery = process.env.ADAPTIVE_AGENT_RECOVERY_TAG;
    const result = JSON.parse(run(['gh', 'run', 'view', runId, '--repo', repository, '--json', 'headSha,headBranch,displayTitle,event,workflowName,status,conclusion'], { capture: true }));
    const expectedCommit = recovery ? process.env.ADAPTIVE_AGENT_RELEASE_TOOLING_COMMIT : manifest.commit;
    if (result.workflowName !== 'release' || result.status !== 'completed' || result.conclusion !== 'success' || !expectedCommit || result.headSha !== expectedCommit) throw new Error('GitHub must successfully finish this exact release commit before macOS promotion.');
    if (recovery) {
      const workflow = JSON.parse(run(['gh', 'api', `repos/${repository}/actions/runs/${runId}`], { capture: true }));
      if (workflow.path !== '.github/workflows/release.yml' || result.event !== 'workflow_dispatch' ||
        result.headBranch !== process.env.ADAPTIVE_AGENT_RECOVERY_BRANCH ||
        result.displayTitle !== `release ${tag} bundle ${process.env.ADAPTIVE_AGENT_BUNDLE_SHA256}`) {
        throw new Error('Successful recovery run must match the workflow, tooling commit, target tag, and exact bundle digest before macOS promotion.');
      }
    }
  }
  for (const [index, item] of manifest.packages.entries()) {
    if (promote) break;
    if (local && index !== 0) continue;
    if (!existing[index]) {
      console.log(`Publishing retained ${item.name}@${version} with ${local ? 'local token authentication' : 'GitHub trusted publishing'}; raw npm output is withheld.`);
      const args = ['publish', resolve(bundleDir, item.filename), '--ignore-scripts', '--provenance=false', '--access', 'public', '--tag', `release-${version.replaceAll('.', '-')}`];
      if (local) localNpm(args);
      else run(['npm', ...args, '--registry', registry], { capture: true });
      console.log(`npm accepted ${item.name}@${version}; public visibility and integrity will be checked after all submissions.`);
    } else {
      console.log(`Reusing published ${item.name}@${version}; retained integrity matches. No publish needed.`);
    }
  }
  if (!promote) {
    const packages = local ? manifest.packages.slice(0, 1) : manifest.packages;
    let pending = packages;
    // Registry propagation overlaps across packages; use one shared ten-minute wait.
    const deadline = Date.now() + 10 * 60_000;
    while (pending.length) {
      const visible = await Promise.all(pending.map((item) => verifyPublished(item)));
      pending = pending.filter((item, index) => {
        if (visible[index]) console.log(`${item.name}@${version}: public, matching retained integrity.`);
        return !visible[index];
      });
      if (!pending.length) break;
      const remaining = deadline - Date.now();
      const status = `Verified ${packages.length - pending.length}/${packages.length} packages. Still pending: ${pending.map((item) => `${item.name}@${version}`).join(', ')}.`;
      if (remaining <= 0) throw new Error(`Public npm verification timed out after 10 minutes. ${status} No channel promotion performed. npm acceptance can precede public visibility or require stage approval. Check registry/stage status before retrying; keep the retained artifacts and do not rebuild.`);
      console.log(`${status} Checking again in ${Math.ceil(Math.min(10_000, remaining) / 1000)}s; ${Math.ceil(remaining / 1000)}s remaining.`);
      await Bun.sleep(Math.min(10_000, remaining));
    }
  }
  if (local && !promote) { console.log(`macOS npm package verified at ${version}; latest/preview remains unchanged until GitHub completes the other platforms.`); return; }
  // Nothing reaches latest/preview until every exact platform version is visible.
  const channel = version.includes('-') ? 'preview' : 'latest';
  const promotePackages = local ? manifest.packages.slice(0, 1) : manifest.packages.slice(1);
  for (const item of manifest.packages) {
    const metadata = await registryMetadata(item.name);
    const current = (metadata?.['dist-tags'] as Record<string, string> | undefined)?.[channel];
    if (current && Bun.semver.order(current, version) > 0) throw new Error(`Refusing to move ${item.name}'s ${channel} backward from ${current} to ${version}.`);
  }
  for (const item of promotePackages) {
    const args = ['dist-tag', 'add', `${item.name}@${version}`, channel];
    if (local) localNpm(args);
    else run(['npm', ...args, '--registry', registry], { capture: true });
  }
  let pending = promotePackages;
  const deadline = Date.now() + 10 * 60_000;
  while (pending.length) {
    const visible = await Promise.all(pending.map(async (item) => {
      const metadata = await registryMetadata(item.name);
      const current = (metadata?.['dist-tags'] as Record<string, string> | undefined)?.[channel];
      if (current && Bun.semver.order(current, version) > 0) throw new Error(`${item.name}'s ${channel} advanced to ${current} while verifying ${version}. Stop and inspect the newer release; do not move the channel backward.`);
      return current === version;
    }));
    pending = pending.filter((item, index) => {
      if (visible[index]) console.log(`${item.name}: ${channel} = ${version}, verified.`);
      return !visible[index];
    });
    if (!pending.length) break;
    const remaining = deadline - Date.now();
    const status = `Verified ${promotePackages.length - pending.length}/${promotePackages.length} ${channel} tags. Pending ${channel} tags: ${pending.map((item) => item.name).join(', ')}.`;
    if (remaining <= 0) throw new Error(`npm ${channel} promotion verification timed out after 10 minutes. ${status} Tag updates were submitted and may still propagate. Resume this release with the retained artifacts; do not rebuild or republish packages.`);
    console.log(`${status} Checking again in ${Math.ceil(Math.min(10_000, remaining) / 1000)}s; ${Math.ceil(remaining / 1000)}s remaining.`);
    await Bun.sleep(Math.min(10_000, remaining));
  }
  console.log(`${local ? 'Local macOS package' : 'GitHub-managed packages'} verified and promoted to ${channel} at ${version}.`);
}

try {
  switch (process.argv[2]) {
    case '--check': checkEnvironment(); break;
    case '--check-local': checkEnvironment(true); break;
    case '--prepare': prepare(); break;
    case '--validate': validateBundle(); console.log(`Retained artifacts verified for ${tag}.`); break;
    case '--status': {
      const manifest = validateBundle();
      requireMacosSmoke(manifest);
      for (const [index, item] of manifest.packages.entries()) {
        const published = await verifyPublished(item);
        console.log(`${item.name}@${version}: ${published ? 'public, matching retained integrity' : 'not publicly visible'}.`);
        if (index === 0 && !published) throw new Error('Recovery requires the original macOS package to be publicly visible with matching integrity. Check npm stage/review status; recovery never republishes it.');
      }
      break;
    }
    case '--macos-smoke': {
      checkEnvironment(true);
      const manifest = validateBundle();
      run(['bun', 'scripts/smoke-release.ts']);
      run(['bun', 'scripts/smoke-release.ts', '--npm']);
      manifest.macosSmoke = macosEvidence(manifest);
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      break;
    }
    case '--publish-macos': await publish(true); break;
    case '--promote-macos': await publish(true, true); break;
    case '--validate-macos': requireMacosSmoke(validateBundle()); break;
    case undefined: await publish(); break;
    default: throw new Error('Usage: bun scripts/publish-npm-packages.ts [--check|--check-local|--prepare|--validate|--status|--macos-smoke|--publish-macos|--promote-macos|--validate-macos]');
  }
} catch (error) {
  console.error(`release: ${(error as Error).message}`);
  process.exit(1);
}
