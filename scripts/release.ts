import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { packageDirectories, registryMetadata, repository, root, run, sha256, validVersion, version } from './release-common.js';

const usage = 'Usage: bun run release -- <patch|minor|major|X.Y.Z[-preview.N]> [--dry-run|--push]\n       bun run release -- resume vX.Y.Z [--bundle-sha256 SHA256] [--dry-run|--push]\n       bun run release -- recover vX.Y.Z --bundle-sha256 SHA256 [--dry-run|--push]';
const authToken = process.env.NODE_AUTH_TOKEN;
delete process.env.NODE_AUTH_TOKEN;
delete process.env.NPM_TOKEN;
const npmEnv = { ...process.env, NODE_AUTH_TOKEN: authToken };

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  if (!args.length || args.includes('--help')) { console.log(usage); return; }
  const action = args.shift()!;
  if (action === 'recover') {
    run(['bun', resolve(import.meta.dir, 'release-recovery.ts'), ...args], { env: npmEnv });
    return;
  }
  const resumeTag = action === 'resume' ? args.shift() : undefined;
  const digestIndex = args.indexOf('--bundle-sha256');
  const digest = digestIndex >= 0 ? args.splice(digestIndex, 2)[1] : undefined;
  if (digestIndex >= 0 && (!digest || !/^[a-f0-9]{64}$/.test(digest))) throw new Error(usage);
  if (args.some((arg) => !['--push', '--dry-run'].includes(arg)) || (args.includes('--push') && args.includes('--dry-run'))) throw new Error(usage);
  const push = args.includes('--push');
  if (action === 'resume' ? !resumeTag || !validVersion(resumeTag.replace(/^v/, '')) : digest !== undefined || !['patch', 'minor', 'major'].includes(action) && !validVersion(action)) throw new Error(usage);

  if (run(['git', 'status', '--porcelain'], { capture: true })) throw new Error('Working tree is not clean. Commit or stash your changes before preparing a release.');
  run(['gh', 'auth', 'status'], { capture: true });
  const repo = JSON.parse(run(['gh', 'repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], { capture: true }));
  if (repo.nameWithOwner !== repository) throw new Error(`Expected repository ${repository}.`);
  const variables = JSON.parse(run(['gh', 'variable', 'list', '--repo', repository, '--json', 'name,value'], { capture: true })) as { name: string; value: string }[];
  const ready = variables.find((variable) => variable.name === 'NPM_TRUSTED_PUBLISHING_READY')?.value;
  if (ready !== 'true') throw new Error('Complete npm trusted publisher setup and set NPM_TRUSTED_PUBLISHING_READY=true. See RELEASING.md.');
  const branch = repo.defaultBranchRef.name as string;
  const origin = run(['git', 'remote', 'get-url', '--push', 'origin'], { capture: true });
  if (![`https://github.com/${repository}.git`, `https://github.com/${repository}`, `git@github.com:${repository}.git`].includes(origin)) throw new Error('origin must point to the release repository on GitHub.');

  if (action === 'resume') {
    const tag = `v${resumeTag!.replace(/^v/, '')}`;
    const refs = run(['git', 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { capture: true }).split('\n');
    const commit = (refs.find((ref) => ref.endsWith('^{}')) ?? refs[0])?.split(/\s+/)[0];
    if (tag !== `v${version}` || !commit || commit !== run(['git', 'rev-parse', 'HEAD'], { capture: true }) || run(['git', 'rev-parse', `${tag}^{commit}`], { capture: true }) !== commit) throw new Error('Resume requires a clean checkout of the exact immutable remote tag and matching manifest version.');
    console.log(`Resume ${tag}: reuse retained artifacts, publish macOS locally, then dispatch GitHub. No version bump.`);
    if (!push) { console.log('Dry run only. Add --push to continue this release.'); return; }
    run(['bun', 'scripts/publish-npm-packages.ts', '--check-local'], { env: npmEnv });
    const work = resolve(root, 'dist/releases', tag);
    const buildEnv = {
      ...process.env,
      COPYFILE_DISABLE: '1',
      ADAPTIVE_AGENT_RELEASE_WORK_DIR: work,
      ADAPTIVE_AGENT_RELEASE_DIR: resolve(work, 'release'),
      ADAPTIVE_AGENT_NPM_DIR: resolve(work, 'npm'),
      ADAPTIVE_AGENT_BUNDLE_DIR: resolve(work, 'npm-tarballs'),
    };
    const tokenEnv = { ...buildEnv, NODE_AUTH_TOKEN: authToken };
    const archive = resolve(work, `release-bundle-${tag}.tar.gz`);
    if (digest) run(['bun', 'scripts/release-bundle.ts', '--import'], { env: { ...buildEnv, ADAPTIVE_AGENT_BUNDLE_SHA256: digest } });
    if (!existsSync(resolve(work, 'npm-tarballs/release-manifest.json'))) {
      for (const directory of packageDirectories) {
        if (await registryMetadata(`@adaptive-agent/${directory}`, version)) throw new Error('This version is partially published. Restore its retained bundle with --bundle-sha256; never rebuild it.');
      }
      if (existsSync(archive)) throw new Error('A bundle already exists. Restore its files with --bundle-sha256 instead of rebuilding.');
      run(['sh', 'scripts/build-release-assets.sh'], { env: buildEnv });
      run(['sh', 'scripts/build-npm-packages.sh'], { env: buildEnv });
      run(['bun', 'scripts/publish-npm-packages.ts', '--prepare'], { env: buildEnv });
    }
    run(['bun', 'scripts/publish-npm-packages.ts', '--validate'], { env: buildEnv });
    run(['bun', 'scripts/publish-npm-packages.ts', '--macos-smoke'], { env: tokenEnv });
    run(['bun', 'run', 'cli:build']);
    if (run(['git', 'status', '--porcelain'], { capture: true })) throw new Error('Build changed tracked or untracked source files. Nothing published.');
    // Retain the exact bytes remotely before the first npm write.
    run(['bun', 'scripts/release-bundle.ts', '--stage'], { env: buildEnv });
    run(['bun', 'scripts/publish-npm-packages.ts', '--publish-macos'], { env: tokenEnv });
    const bundleDigest = sha256(readFileSync(archive));
    console.log(`Retained bundle digest: ${bundleDigest}. Keep this digest for recovery.`);
    const dispatchedAt = Date.now();
    run(['gh', 'workflow', 'run', 'release.yml', '--repo', repository, '--ref', tag, '-f', `bundle_sha256=${bundleDigest}`]);
    let runId: number | undefined;
    for (let attempt = 0; attempt < 10 && !runId; attempt++) {
      const runs = JSON.parse(run(['gh', 'run', 'list', '--repo', repository, '--workflow', 'release.yml', '--branch', tag, '--event', 'workflow_dispatch', '--json', 'databaseId,headSha,createdAt'], { capture: true })) as { databaseId: number; headSha: string; createdAt: string }[];
      runId = runs.find((item) => item.headSha === commit && Date.parse(item.createdAt) >= dispatchedAt - 1000)?.databaseId;
      if (!runId) await Bun.sleep(2000);
    }
    if (!runId) throw new Error('GitHub accepted the dispatch but the run is not visible yet. Check Actions before retrying the same tag; nothing was rebuilt.');
    console.log(`Waiting for https://github.com/${repository}/actions/runs/${runId}; keep this command running for final local macOS promotion.`);
    run(['gh', 'run', 'watch', String(runId), '--repo', repository, '--exit-status']);
    run(['bun', 'scripts/publish-npm-packages.ts', '--promote-macos'], { env: { ...tokenEnv, ADAPTIVE_AGENT_RELEASE_RUN_ID: String(runId) } });
    console.log(`Release ${tag} completed. All five package channels are aligned.`);
    return;
  }

  if (run(['git', 'branch', '--show-current'], { capture: true }) !== branch) throw new Error(`Release preparation requires the default branch ${branch}. Merge through your normal PR process first.`);
  const protectedBranch = run(['gh', 'api', `repos/${repository}/branches/${encodeURIComponent(branch)}`, '--jq', '.protected'], { capture: true }) === 'true';
  const head = run(['git', 'rev-parse', 'HEAD'], { capture: true });
  const remoteHead = run(['git', 'ls-remote', 'origin', `refs/heads/${branch}`], { capture: true }).split(/\s+/)[0];
  if (head !== remoteHead) throw new Error(`Local ${branch} must exactly match origin/${branch}. Push/merge reviewed changes and pull before releasing.`);
  const remoteTags = run(['git', 'ls-remote', '--tags', 'origin'], { capture: true });
  const knownVersions = [version, ...remoteTags.split('\n').map((line) => line.split('refs/tags/v')[1]?.replace(/\^\{\}$/, '')).filter((value): value is string => !!value && validVersion(value))];
  for (const directory of packageDirectories) {
    const metadata = await registryMetadata(`@adaptive-agent/${directory}`);
    if (!metadata?.versions) throw new Error(`Could not read published versions for ${directory}; refusing to guess the next release number.`);
    knownVersions.push(...Object.keys(metadata.versions).filter(validVersion));
  }
  const highest = knownVersions.sort(Bun.semver.order).at(-1)!;
  const [major, minor, patch] = highest.split('-')[0]!.split('.').map(Number);
  const next = action === 'major' ? `${major! + 1}.0.0` : action === 'minor' ? `${major}.${minor! + 1}.0` : action === 'patch' ? `${major}.${minor}.${patch! + 1}` : action;
  if (!validVersion(next) || Bun.semver.order(next, highest) <= 0) throw new Error(`Release version ${next} must be newer than ${highest}, including existing partial npm releases.`);
  const tag = `v${next}`;
  if (remoteTags.split('\n').some((line) => line.split(/\s+/)[1] === `refs/tags/${tag}`) || run(['git', 'tag', '--list', tag], { capture: true })) throw new Error(`${tag} already exists. Use resume for a failed release.`);
  console.log(`Release plan: ${version} -> ${next}; commit/tag and atomic push; local Apple Silicon build and macOS npm publish; GitHub tests and publishes the remaining packages via OIDC.`);
  if (protectedBranch) {
    console.log('The default branch is protected. Prepare the planned version through a reviewed release PR instead; see RELEASING.md. Nothing changed.');
    if (push) throw new Error('Refusing to bypass branch protection.');
    return;
  }
  if (!push) { console.log('Dry run only. No files, commits, tags, or remotes changed. Add --push to initiate this release.'); return; }

  run(['bun', 'scripts/publish-npm-packages.ts', '--check-local'], { env: npmEnv });
  run(['git', 'var', 'GIT_AUTHOR_IDENT'], { capture: true });
  run(['bun', 'run', 'release:test']);
  run(['bun', 'run', 'boundaries:test']);
  run(['bun', 'run', 'boundaries:check']);
  run(['bun', 'run', '--cwd', 'packages/gateway-protocol', 'build']);
  run(['bun', 'run', '--cwd', 'packages/gateway-client', 'build']);
  run(['bun', 'run', '--cwd', 'packages/capability-gateway', 'build']);
  const scratch = resolve(root, '.amp/in/orb-backup');
  mkdirSync(scratch, { recursive: true });
  const testHome = mkdtempSync(resolve(scratch, 'release-test-home-'));
  const testEnv = { ...process.env, HOME: testHome, ADAPTIVE_AGENT_HOME: resolve(testHome, '.adaptiveAgent') };
  mkdirSync(testEnv.ADAPTIVE_AGENT_HOME);
  try {
    run(['bun', 'run', '--cwd', 'packages/cli', 'test', 'src/install/install.test.ts', 'src/adaptive-agent.test.ts', 'src/command-integration.test.ts'], { env: testEnv });
    run(['bun', 'run', '--cwd', 'packages/agent-sdk', 'test', 'src/index.test.ts'], { env: testEnv });
  } finally { rmSync(testHome, { recursive: true, force: true }); }
  const manifestPath = resolve(root, 'packages/cli/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.version = next;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  run(['bun', 'install', '--lockfile-only', '--ignore-scripts']);
  const changed = run(['git', 'diff', '--name-only'], { capture: true }).split('\n');
  if (changed.some((path) => !['packages/cli/package.json', 'bun.lock'].includes(path)) || run(['git', 'ls-files', '--others', '--exclude-standard'], { capture: true })) throw new Error('Unexpected file changed during release preparation. Nothing committed or pushed.');
  run(['git', 'add', '--', 'packages/cli/package.json', 'bun.lock']);
  run(['git', 'commit', '-m', `release: ${tag}`]);
  run(['git', 'tag', '-a', tag, '-m', `Adaptive Agent ${tag}`]);
  console.log(`Prepared ${tag} locally. If the following atomic push fails, keep this commit/tag and retry: git push --atomic origin HEAD:refs/heads/${branch} refs/tags/${tag}`);
  run(['git', 'push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`]);
  console.log(`If a later step fails, continue with: bun run release -- resume ${tag} --push`);
  // A new process reads the committed manifest version; the local bundle is clean.
  run(['bun', import.meta.path, 'resume', tag, '--push'], { env: npmEnv });
}

try { await main(); } catch (error) { console.error(`release: ${(error as Error).message}`); process.exit(1); }
