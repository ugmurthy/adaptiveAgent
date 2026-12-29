import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { packageDirectories, registryMetadata, repository, root, run, validVersion, version } from './release-common.js';

const usage = 'Usage: bun run release -- <patch|minor|major|X.Y.Z[-preview.N]> [--dry-run|--push]\n       bun run release -- resume vX.Y.Z --run-id ID [--dry-run|--push]';

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  if (!args.length || args.includes('--help')) { console.log(usage); return; }
  const action = args.shift()!;
  const resumeTag = action === 'resume' ? args.shift() : undefined;
  const runIdIndex = args.indexOf('--run-id');
  const runId = runIdIndex >= 0 ? args.splice(runIdIndex, 2)[1] : undefined;
  if (runIdIndex >= 0 && !runId) throw new Error(usage);
  if (args.some((arg) => !['--push', '--dry-run'].includes(arg)) || (args.includes('--push') && args.includes('--dry-run'))) throw new Error(usage);
  const push = args.includes('--push');
  if (action === 'resume' ? !resumeTag || !validVersion(resumeTag.replace(/^v/, '')) || !runId || !/^\d+$/.test(runId) : runId !== undefined || !['patch', 'minor', 'major'].includes(action) && !validVersion(action)) throw new Error(usage);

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
    const source = JSON.parse(run(['gh', 'run', 'view', runId!, '--repo', repository, '--json', 'headSha,workflowName'], { capture: true }));
    const refs = run(['git', 'ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { capture: true }).split('\n');
    const commit = (refs.find((ref) => ref.endsWith('^{}')) ?? refs[0])?.split(/\s+/)[0];
    if (!commit || commit !== source.headSha || source.workflowName !== 'release') throw new Error('Resume run must be the release workflow for this exact remote tag commit.');
    console.log(`Resume ${tag} from run ${runId}, reusing its retained artifacts. No version bump.`);
    if (push) run(['gh', 'workflow', 'run', 'release.yml', '--repo', repository, '--ref', tag, '-f', `resume_run_id=${runId}`]);
    else console.log('Dry run only. Add --push to dispatch the recovery workflow.');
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
  console.log(`Release plan: ${version} -> ${next}; commit and tag on ${branch}; atomic push to origin; GitHub Actions builds and publishes via OIDC.`);
  if (protectedBranch) {
    console.log('The default branch is protected. Prepare the planned version through a reviewed release PR instead; see RELEASING.md. Nothing changed.');
    if (push) throw new Error('Refusing to bypass branch protection.');
    return;
  }
  if (!push) { console.log('Dry run only. No files, commits, tags, or remotes changed. Add --push to initiate this release.'); return; }

  run(['git', 'var', 'GIT_AUTHOR_IDENT'], { capture: true });
  run(['bun', 'run', 'release:test']);
  run(['bun', 'run', 'boundaries:check']);
  const manifestPath = resolve(root, 'packages/cli/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.version = next;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  run(['bun', 'install', '--lockfile-only', '--ignore-scripts']);
  run(['bun', 'run', 'cli:build']);
  const env = { ...process.env };
  for (const key of ['ADAPTIVE_AGENT_VERSION', 'ADAPTIVE_AGENT_COMMIT', 'ADAPTIVE_AGENT_TARGET', 'ADAPTIVE_AGENT_BUILD_TIMESTAMP']) delete env[key];
  const built = JSON.parse(run(['bun', 'packages/cli/dist/adaptive-agent.js', '--version', '--output', 'json'], { capture: true, env }));
  if (built.version !== next) throw new Error('Local CLI build did not embed the planned version. Nothing pushed.');
  const changed = run(['git', 'diff', '--name-only'], { capture: true }).split('\n');
  if (changed.some((path) => !['packages/cli/package.json', 'bun.lock'].includes(path)) || run(['git', 'ls-files', '--others', '--exclude-standard'], { capture: true })) throw new Error('Unexpected file changed during release preparation. Nothing committed or pushed.');
  run(['git', 'add', '--', 'packages/cli/package.json', 'bun.lock']);
  run(['git', 'commit', '-m', `release: ${tag}`]);
  run(['git', 'tag', '-a', tag, '-m', `Adaptive Agent ${tag}`]);
  console.log(`Prepared ${tag} locally. If the following atomic push fails, keep this commit/tag and retry: git push --atomic origin HEAD:refs/heads/${branch} refs/tags/${tag}`);
  run(['git', 'push', '--atomic', 'origin', `HEAD:refs/heads/${branch}`, `refs/tags/${tag}`]);
  console.log(`Release started. Follow https://github.com/${repository}/actions/workflows/release.yml . Do not bump again if publishing fails; resume using that run's artifacts.`);
}

try { await main(); } catch (error) { console.error(`release: ${(error as Error).message}`); process.exit(1); }
