import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { repository, root, run, validVersion } from './release-common.js';

const usage = 'Usage: bun run release -- recover vX.Y.Z --bundle-sha256 SHA256 [--dry-run|--push]';
const token = process.env.NODE_AUTH_TOKEN;
delete process.env.NODE_AUTH_TOKEN;
delete process.env.NPM_TOKEN;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const tag = args.shift();
  const digestIndex = args.indexOf('--bundle-sha256');
  const digest = digestIndex >= 0 ? args.splice(digestIndex, 2)[1] : undefined;
  if (!tag?.startsWith('v') || !validVersion(tag.slice(1)) || !digest || !/^[a-f0-9]{64}$/.test(digest) ||
    args.some(arg => !['--push', '--dry-run'].includes(arg)) || args.includes('--push') && args.includes('--dry-run')) throw new Error(usage);
  const push = args.includes('--push');
  if (run(['git', 'status', '--porcelain'], { capture: true })) throw new Error('Recovery requires a clean checkout of updated main. Commit or stash changes first.');
  run(['gh', 'auth', 'status'], { capture: true });
  const repo = JSON.parse(run(['gh', 'repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], { capture: true }));
  if (repo.nameWithOwner !== repository) throw new Error(`Expected repository ${repository}.`);
  const branch = repo.defaultBranchRef.name as string;
  const origin = run(['git', 'remote', 'get-url', '--push', 'origin'], { capture: true });
  if (![`https://github.com/${repository}.git`, `https://github.com/${repository}`, `git@github.com:${repository}.git`].includes(origin)) throw new Error('origin must point to the release repository on GitHub.');
  const tooling = run(['git', 'rev-parse', 'HEAD'], { capture: true });
  const remote = run(['git', 'ls-remote', 'origin', `refs/heads/${branch}`], { capture: true }).split(/\s+/)[0];
  if (run(['git', 'branch', '--show-current'], { capture: true }) !== branch || tooling !== remote) throw new Error(`Recovery tooling must be committed on ${branch} and exactly match origin/${branch}. Pull reviewed recovery changes first.`);
  const refs = run(['git', 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { capture: true }).split('\n');
  const commit = (refs.find(ref => ref.endsWith('^{}')) ?? refs[0])?.split(/\s+/)[0];
  if (!commit || run(['git', 'rev-parse', `${tag}^{commit}`], { capture: true }) !== commit) throw new Error('Local release tag must match the immutable remote tag. Fetch tags without replacing existing tags.');

  console.log(`Recover ${tag} with tooling ${tooling}: verify original source and bundle; no builds, version changes, retagging, or macOS package publication.`);
  const scratch = resolve(root, '.amp/in/orb-backup');
  mkdirSync(scratch, { recursive: true });
  const temp = mkdtempSync(resolve(scratch, 'release-recovery-'));
  const source = resolve(temp, 'source');
  const work = resolve(temp, 'bundle');
  const localArchive = resolve(root, 'dist/releases', tag, `release-bundle-${tag}.tar.gz`);
  let attached = false;
  try {
    run(['git', 'worktree', 'add', '--detach', source, commit], { capture: true });
    attached = true;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ADAPTIVE_AGENT_RELEASE_ROOT: source,
      ADAPTIVE_AGENT_RELEASE_TAG: tag,
      ADAPTIVE_AGENT_RECOVERY_TAG: tag,
      ADAPTIVE_AGENT_RECOVERY_BRANCH: branch,
      ADAPTIVE_AGENT_RELEASE_TOOLING_COMMIT: tooling,
      ADAPTIVE_AGENT_BUNDLE_SHA256: digest,
      ADAPTIVE_AGENT_RELEASE_WORK_DIR: work,
      ADAPTIVE_AGENT_RELEASE_DIR: resolve(work, 'release'),
      ADAPTIVE_AGENT_BUNDLE_DIR: resolve(work, 'npm-tarballs'),
      ADAPTIVE_AGENT_BUNDLE_ARCHIVE: existsSync(localArchive) ? localArchive : undefined,
      ADAPTIVE_AGENT_NPM_DIAGNOSTICS_DIR: resolve(scratch, 'npm-diagnostics'),
    };
    const publisher = resolve(import.meta.dir, 'publish-npm-packages.ts');
    // Import into scratch, never modify the retained archive or its original files.
    run(['bun', resolve(import.meta.dir, 'release-bundle.ts'), '--import'], { env });
    run(['bun', publisher, '--status'], { env });
    if (!push) {
      console.log('Recovery validation passed. No npm writes or workflow dispatch. Add --push to rerun native smoke tests, publish only missing CI-managed packages, and finish promotion.');
      return;
    }
    const tokenEnv = { ...env, NODE_AUTH_TOKEN: token };
    run(['bun', publisher, '--check-local'], { env: tokenEnv });
    // Recheck the retained Mac binaries without rewriting the smoke receipt.
    run(['bun', resolve(import.meta.dir, 'smoke-release.ts')], { env });
    run(['bun', resolve(import.meta.dir, 'smoke-release.ts'), '--npm'], { env });
    const dispatchedAt = Date.now();
    const title = `release ${tag} bundle ${digest}`;
    run(['gh', 'workflow', 'run', 'release.yml', '--repo', repository, '--ref', branch,
      '-f', `recovery_tag=${tag}`, '-f', `tooling_commit=${tooling}`, '-f', `bundle_sha256=${digest}`]);
    let runId: number | undefined;
    for (let attempt = 0; attempt < 10 && !runId; attempt++) {
      const runs = JSON.parse(run(['gh', 'run', 'list', '--repo', repository, '--workflow', 'release.yml', '--branch', branch,
        '--event', 'workflow_dispatch', '--json', 'databaseId,headSha,displayTitle,createdAt'], { capture: true })) as { databaseId: number; headSha: string; displayTitle: string; createdAt: string }[];
      runId = runs.find(item => item.headSha === tooling && item.displayTitle === title && Date.parse(item.createdAt) >= dispatchedAt - 1000)?.databaseId;
      if (!runId) await Bun.sleep(2000);
    }
    if (!runId) throw new Error('No matching recovery run is visible yet. Check Actions before retrying; no package was published locally.');
    console.log(`Waiting for https://github.com/${repository}/actions/runs/${runId}; keep this command running for local macOS channel promotion.`);
    run(['gh', 'run', 'watch', String(runId), '--repo', repository, '--exit-status']);
    run(['bun', publisher, '--promote-macos'], { env: { ...tokenEnv, ADAPTIVE_AGENT_RELEASE_RUN_ID: String(runId) } });
    console.log(`Recovery completed for ${tag}. GitHub and all five npm package channels are aligned.`);
  } finally {
    if (attached) run(['git', 'worktree', 'remove', '--force', source], { capture: true });
    rmSync(temp, { recursive: true, force: true });
  }
}

try { await main(); } catch (error) { console.error(`release: ${(error as Error).message}`); process.exit(1); }
