import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { root, run } from './release-common.js';

const fixtures: string[] = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture(version = '2.7.9') {
  const base = resolve(root, '.amp/in/orb-backup');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(resolve(base, 'release-test-'));
  fixtures.push(path);
  const write = (name: string, data: string) => { mkdirSync(dirname(resolve(path, name)), { recursive: true }); writeFileSync(resolve(path, name), data); };
  for (const file of ['release.ts', 'release-recovery.ts', 'release-common.ts', 'publish-npm-packages.ts', 'release-bundle.ts']) {
    mkdirSync(resolve(path, 'scripts'), { recursive: true });
    cpSync(resolve(root, 'scripts', file), resolve(path, 'scripts', file));
  }
  write('packages/cli/package.json', JSON.stringify({ name: '@adaptive-agent/cli', version }));
  write('bun.lock', 'fixture workspace version');
  write('.gitignore', 'dist/\nremote/\nstate.json\nmock.ts\n.amp/\n');
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: path, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git('init', '-b', 'main'); git('config', 'user.name', 'Release Test'); git('config', 'user.email', 'release-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.'); git('commit', '-m', 'fixture'); git('tag', `v${version}`);
  git('remote', 'add', 'origin', 'https://github.com/ugmurthy/adaptiveAgent.git');
  const commit = git('rev-parse', 'HEAD');
  const directories = ['cli-darwin-arm64', 'cli-linux-arm64', 'cli-linux-x64', 'cli-win32-x64', 'cli'];
  const names = directories.map((name) => `@adaptive-agent/${name}`);
  const statePath = resolve(path, 'state.json');
  const save = (data: object) => writeFileSync(statePath, JSON.stringify(data));
  save({ calls: [], published: {}, tags: {}, known: Object.fromEntries(names.map((name, index) => [name, index === 1 ? '2.7.11' : '2.7.10'])) });
  // Stub service and process boundaries, not release logic. An unrecognized write fails closed.
  write('mock.ts', `
    import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    if (process.env.RELEASE_TEST_MAC === 'true') {
      Object.defineProperty(process, 'platform', {value: 'darwin'});
      Object.defineProperty(process, 'arch', {value: 'arm64'});
    }
    const path = ${JSON.stringify(statePath)};
    const load = () => JSON.parse(readFileSync(path, 'utf8'));
    const save = (value) => writeFileSync(path, JSON.stringify(value));
    const now = Date.now;
    Date.now = () => load().visibilityDelays || load().promotionDelays ? load().elapsed ?? 0 : now();
    const sleep = Bun.sleep;
    Bun.sleep = async (ms) => {
      const state = load();
      if (!state.visibilityDelays && !state.promotionDelays) return sleep(ms);
      state.elapsed = (state.elapsed ?? 0) + ms;
      save(state);
    };
    const original = Bun.spawnSync;
    const result = (value = '', code = 0) => ({ exitCode: code, stdout: Buffer.from(value), stderr: Buffer.alloc(0), success: code === 0 });
    Bun.spawnSync = (argv, options) => {
      const args = [...(Array.isArray(argv) ? argv : argv.cmd)];
      const script = args[1];
      if (args[0] === 'bun' && args[1].includes('/scripts/')) args[1] = 'scripts/' + args[1].split('/').at(-1);
      const state = load();
      if (options?.env?.NODE_AUTH_TOKEN && args[0] !== 'npm' && !args.some(arg => ['--check-local', '--macos-smoke', '--publish-macos', '--promote-macos', 'resume'].includes(arg)) && args[1] !== 'scripts/release-recovery.ts') {
        state.credentialLeak = true; save(state);
      }
      if (args[0] === 'gh') {
        if (args[1] === 'repo') return result(JSON.stringify({nameWithOwner: 'ugmurthy/adaptiveAgent', defaultBranchRef: {name: 'main'}}));
        if (args[1] === 'variable') return result(JSON.stringify(state.notReady ? [] : [{name: 'NPM_TRUSTED_PUBLISHING_READY', value: 'true'}]));
        if (args[1] === 'api') {
          if (args[2].includes('/actions/runs/')) return result(JSON.stringify({path: state.wrongWorkflow ? 'different.yml' : '.github/workflows/release.yml'}));
          return args.includes('--slurp') ? result(JSON.stringify([state.release ? [state.release] : []])) : result(state.protected ? 'true' : 'false');
        }
        if (args[1] === 'auth') return result();
        state.calls.push(args); save(state);
        if (args[1] === 'workflow') return result();
        if (args[1] === 'run') {
          if (args[2] === 'list') return result(JSON.stringify([{databaseId: 123, headSha: state.toolingCommit ?? ${JSON.stringify(commit)}, displayTitle: state.title, createdAt: new Date().toISOString()}]));
          if (args[2] === 'watch') {
            if (state.recovery && !state.ciFailure) {
              const bundle = JSON.parse(readFileSync(${JSON.stringify(resolve(path, 'dist/npm-tarballs/release-manifest.json'))}, 'utf8'));
              for (const item of bundle.packages) state.published[item.name] = item.integrity;
              save(state);
            }
            return result('', state.ciFailure ? 1 : 0);
          }
          if (args[2] === 'view') return result(JSON.stringify({workflowName: 'release', headSha: state.wrongCiCommit ? 'different' : state.toolingCommit ?? ${JSON.stringify(commit)}, headBranch: 'main', displayTitle: state.wrongTitle ? 'different bundle' : state.title, event: 'workflow_dispatch', status: 'completed', conclusion: state.ciFailure ? 'failure' : 'success'}));
        }
        if (args[1] === 'release') {
          const name = 'release-bundle-v${version}.tar.gz';
          const remote = ${JSON.stringify(resolve(path, 'remote'))};
          mkdirSync(remote, {recursive: true});
          if (args[2] === 'create') {state.release = {tag_name: 'v${version}', draft: true, assets: []}; save(state); return result();}
          if (args[2] === 'upload') {
            cpSync(args[4], resolve(remote, name));
            state.release.assets.push({name}); save(state); return result();
          }
          if (args[2] === 'download') {
            if (state.failDownload) return result('', 1);
            cpSync(resolve(remote, name), resolve(args[args.indexOf('--dir') + 1], name)); return result();
          }
        }
        throw Error('Unexpected gh operation');
      }
      if (args[0] === 'git' && args[1] === 'ls-remote') return result(args.includes('--tags') ? 'old refs/tags/v2.7.8' : args.some(arg => arg.startsWith('refs/tags/')) ? ${JSON.stringify(commit + '\trefs/tags/v' + version)} : (state.toolingCommit ?? ${JSON.stringify(commit)}) + '\trefs/heads/main');
      if (args[0] === 'git' && args[1] === 'push') {
        if (!args.includes('--atomic')) throw Error('A release push must be atomic');
        state.calls.push(args); save(state); return result();
      }
      if (args[0] === 'bun') {
        if (args[1] === 'install') { writeFileSync(${JSON.stringify(resolve(path, 'bun.lock'))}, 'updated workspace version'); return result(); }
        if (args[1] === 'run') {
          if (args.includes('test') && (!options?.env?.ADAPTIVE_AGENT_HOME || options.env.HOME === process.env.HOME)) return result('', 1);
          return result();
        }
        if (args[1].endsWith('release.ts') && args[2] === 'resume') { state.calls.push(['continue', ...args.slice(2)]); save(state); return result(); }
        if (args[1] === 'scripts/release-recovery.ts') return original([process.execPath, '--preload', ${JSON.stringify(resolve(path, 'mock.ts'))}, script, ...args.slice(2)], options);
        if (args[1] === 'scripts/publish-npm-packages.ts' || args[1] === 'scripts/smoke-release.ts' || args[1] === 'scripts/release-bundle.ts') {
          state.calls.push(args.slice(1)); save(state);
          if (['--validate', '--validate-macos', '--import', '--status'].includes(args[2]) || state.recovery && args[2] === '--promote-macos') return original([process.execPath, '--preload', ${JSON.stringify(resolve(path, 'mock.ts'))}, script, ...args.slice(2)], options);
          if (args[2] === '--stage') {
            if (state.failStage) return result('', 1);
            writeFileSync(resolve(options.env.ADAPTIVE_AGENT_RELEASE_WORK_DIR, 'release-bundle-v${version}.tar.gz'), 'retained bundle');
          }
          return result('', state.failSmoke && args[1] === 'scripts/smoke-release.ts' ? 1 : 0);
        }
        if (args[1] === 'packages/cli/dist/adaptive-agent.js') return result(JSON.stringify({version: JSON.parse(readFileSync(${JSON.stringify(resolve(path, 'packages/cli/package.json'))}, 'utf8')).version}));
        throw Error('Unexpected bun operation');
      }
      if (args[0] === 'node' && args[1] === '--version') return result('v24.16.0');
      if (args[0] === 'npm') {
        if (args[1] === '--version') return result('11.21.0');
        if (args[1] === 'whoami') return result('fixture-maintainer');
        state.calls.push(args.slice(1));
        save(state);
        if (args[1] === 'publish') {
          const bundle = JSON.parse(readFileSync(${JSON.stringify(resolve(path, 'dist/npm-tarballs/release-manifest.json'))}, 'utf8'));
          const item = bundle.packages.find((entry) => args[2].endsWith(entry.filename));
          state.published[item.name] = item.integrity;
          save(state);
          if (state.failPublish === item.name) return result('', 1);
          return result();
        }
        if (args[1] === 'dist-tag') {
          const bundle = JSON.parse(readFileSync(${JSON.stringify(resolve(path, 'dist/npm-tarballs/release-manifest.json'))}, 'utf8'));
          if (bundle.packages.some(item => !state.published[item.name] || (state.elapsed ?? 0) < (state.visibilityDelays?.[item.name] ?? 0))) {
            throw Error('Cannot promote before every package is public');
          }
          const name = args[3].slice(0, args[3].lastIndexOf('@'));
          state.tags[name] = args[4];
          state.promotedAt ??= {}; state.promotedAt[name] = state.elapsed ?? 0;
          save(state); return result();
        }
        if (args[1] !== 'pack') throw Error('Unexpected npm operation');
      }
      return original(argv, options);
    };
    globalThis.fetch = async (url) => {
      const state = load();
      if (state.registryError) return new Response('', {status: 503});
      const parts = new URL(url).pathname.slice(1).split('/');
      const name = decodeURIComponent(parts[0]);
      if (parts[1]) return state.published[name] && (state.elapsed ?? 0) >= (state.visibilityDelays?.[name] ?? 0)
        ? Response.json({ dist: {integrity: state.published[name]} }) : new Response('', {status: 404});
      if (state.promotionDelays) {
        const current = state.latestOverride || (state.newerTagAt !== undefined && state.elapsed >= state.newerTagAt ? '9.0.0'
          : state.tags[name] && (state.elapsed ?? 0) >= state.promotedAt[name] + (state.promotionDelays[name] ?? 0) ? ${JSON.stringify(version)} : state.staleTag);
        return Response.json({'dist-tags': current ? {[state.tags[name] || 'latest']: current} : {}});
      }
      return Response.json({versions: {[state.known[name]]: {}}, 'dist-tags': { [state.tags[name] || 'latest']: state.latestOverride || ${JSON.stringify(version)} }});
    };
  `);
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'ugmurthy/adaptiveAgent', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: `v${version}`, ADAPTIVE_AGENT_RELEASE_TAG: `v${version}`, NPM_TRUSTED_PUBLISHING_READY: 'true', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.invalid', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture', NODE_AUTH_TOKEN: '', NPM_TOKEN: '', ADAPTIVE_AGENT_NPM_DIR: resolve(path, 'dist/npm'), ADAPTIVE_AGENT_RELEASE_DIR: resolve(path, 'dist/release'), ADAPTIVE_AGENT_BUNDLE_DIR: resolve(path, 'dist/npm-tarballs') };
  const execute = (script: string, args: string[] = [], overrides: NodeJS.ProcessEnv = {}) => {
    const result = Bun.spawnSync([process.execPath, '--preload', resolve(path, 'mock.ts'), resolve(path, 'scripts', script), ...args], { cwd: path, env: { ...env, ...overrides }, stdout: 'pipe', stderr: 'pipe' });
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  };
  const packages = () => {
    for (const [index, directory] of directories.entries()) {
      const manifest: Record<string, unknown> = { name: names[index], version, repository: { url: 'git+https://github.com/ugmurthy/adaptiveAgent.git' }, files: ['bin'] };
      if (directory === 'cli') {
        manifest.optionalDependencies = Object.fromEntries(names.slice(0, -1).map((name) => [name, version]));
      } else { const [, os, cpu] = directory.split('-'); manifest.os = [os]; manifest.cpu = [cpu]; }
      write(`dist/npm/${directory}/package.json`, JSON.stringify(manifest));
      for (const command of ['adaptive-agent', 'trace-session']) write(`dist/npm/${directory}/bin/${command}${directory === 'cli' ? '.js' : directory.includes('win32') ? '.exe' : ''}`, 'fixture executable');
    }
    const files: string[] = [];
    for (const target of ['darwin-arm64', 'linux-arm64', 'linux-x64', 'windows-x64']) {
      for (const suffix of ['', '-runtime']) files.push(`adaptive-agent${suffix}-v${version}-${target}.${target.startsWith('windows') ? 'zip' : 'tar.gz'}`);
    }
    files.push('install.sh', 'install.ps1');
    for (const name of files) write(`dist/release/${name}`, name);
    write('dist/release/checksums.txt', files.map((name) => `${createHash('sha256').update(name).digest('hex')}  ${name}`).join('\n') + '\n');
  };
  const local = { GITHUB_ACTIONS: '', RELEASE_TEST_MAC: 'true', NODE_AUTH_TOKEN: 'fixture-local-token' };
  return { path, write, execute, packages, names, save, local, state: () => JSON.parse(readFileSync(statePath, 'utf8')), git };
}

test('release runner invokes native npm and captures its output', () => {
  expect(run(['npm', '--version'], { capture: true })).toMatch(/^\d+\.\d+\.\d+/);
});

test.skipIf(process.platform !== 'win32')('release runner extracts drive-letter archives even when another tar leads PATH', () => {
  const base = resolve(root, '.amp/in/orb-backup');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(resolve(base, 'native-tar-test-'));
  fixtures.push(path);
  for (const directory of ['bin', 'input', 'output']) mkdirSync(resolve(path, directory));
  writeFileSync(resolve(path, 'input/result.txt'), 'retained archive contents');
  const archive = resolve(path, 'release archive.zip');
  const nativeTar = resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  run([nativeTar, '-a', '-cf', archive, '-C', resolve(path, 'input'), 'result.txt']);
  // A PATH-selected executable would fail. The release runner must use Windows tar.
  writeFileSync(resolve(path, 'bin/tar.exe'), 'not a Windows executable');
  const env = { ...process.env };
  const searchPath = env.PATH ?? env.Path ?? '';
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
  env.PATH = `${resolve(path, 'bin')}${delimiter}${searchPath}`;
  run(['tar', '-xf', archive, '-C', resolve(path, 'output')], { env });
  expect(readFileSync(resolve(path, 'output/result.txt'), 'utf8')).toBe('retained archive contents');
});

test('release import can see draft bundles without granting smoke jobs write access', () => {
  const workflow = Bun.YAML.parse(readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8')) as {
    permissions: Record<string, string>;
    jobs: Record<string, { permissions?: Record<string, string> }>;
  };
  expect(workflow.jobs.import!.permissions?.contents ?? workflow.permissions.contents).toBe('write');
  expect(workflow.permissions.contents).toBe('read');
  expect(workflow.jobs.smoke!.permissions?.contents ?? workflow.permissions.contents).toBe('read');
});

test('release dry run advances beyond partial platform publications without changing Git or files', () => {
  const f = fixture();
  const result = f.execute('release.ts', ['patch', '--dry-run']);
  expect(result.code).toBe(0);
  expect(result.output).toContain('2.7.9 -> 2.7.12');
  expect(f.git('status', '--porcelain')).toBe('');
  expect(f.git('tag', '--list')).toBe('v2.7.9');
  expect(f.execute('release.ts', ['2.7.10']).code).toBe(1);
  const state = f.state(); state.protected = true; f.save(state);
  expect(f.execute('release.ts', ['patch']).output).toContain('default branch is protected');
  f.write('uncommitted.txt', 'change');
  expect(f.execute('release.ts', ['patch']).output).toContain('Working tree is not clean');
});

test('release initiation commits the bumped version and pushes the matching annotated tag atomically', () => {
  const f = fixture();
  const result = f.execute('release.ts', ['patch', '--push']);
  expect(result.output).toContain('continue with: bun run release -- resume v2.7.12 --push');
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(resolve(f.path, 'packages/cli/package.json'), 'utf8')).version).toBe('2.7.12');
  expect(f.git('rev-parse', 'v2.7.12^{commit}')).toBe(f.git('rev-parse', 'HEAD'));
  expect(f.git('status', '--porcelain')).toBe('');
  expect(f.state().calls).toContainEqual(['git', 'push', '--atomic', 'origin', 'HEAD:refs/heads/main', 'refs/tags/v2.7.12']);
  expect(f.state().calls).toContainEqual(['continue', 'resume', 'v2.7.12', '--push']);
});

test('publishing preflight rejects missing setup, OIDC, token fallback, and mismatched tags', () => {
  const f = fixture();
  expect(f.execute('publish-npm-packages.ts', ['--check']).code).toBe(0);
  for (const [override, message] of [
    [{ NPM_TRUSTED_PUBLISHING_READY: '' }, 'Configure trusted publishing'],
    [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }, 'Missing GitHub OIDC'],
    [{ NODE_AUTH_TOKEN: 'fixture-token' }, 'Unset NODE_AUTH_TOKEN'],
    [{ GITHUB_REF_NAME: 'v2.7.10' }, 'does not match CLI manifest'],
  ] as const) expect(f.execute('publish-npm-packages.ts', ['--check'], override).output).toContain(message);
  expect(f.state().calls).toEqual([]);
});

test('preparation validates every package before packing and detects retained tarball and archive tampering', () => {
  const f = fixture(); f.packages();
  const wrapper = JSON.parse(readFileSync(resolve(f.path, 'dist/npm/cli/package.json'), 'utf8'));
  f.write('dist/npm/cli/package.json', JSON.stringify({ ...wrapper, version: '2.7.8' }));
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).output).toContain('mismatch in cli');
  expect(f.state().calls).toEqual([]);
  f.write('dist/npm/cli/package.json', JSON.stringify(wrapper));
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--validate']).code).toBe(0);
  const manifest = JSON.parse(readFileSync(resolve(f.path, 'dist/npm-tarballs/release-manifest.json'), 'utf8'));
  expect(manifest.packages.map((item: { name: string }) => item.name)).toEqual(f.names);
  f.write(`dist/npm-tarballs/${manifest.packages[0].filename}`, 'tampered');
  expect(f.execute('publish-npm-packages.ts', ['--validate']).output).toContain('Retained tarball changed');
  f.write('dist/release/install.sh', 'tampered');
  expect(f.execute('publish-npm-packages.ts', ['--validate']).output).toContain('checksum for install.sh');
}, 30_000);

test.each(['2.7.9', '2.8.0-preview.10'])('publishing %s resumes identical tarballs and promotes only after all platforms and wrapper exist', (version) => {
  const f = fixture(version); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local).code).toBe(0);
  expect(Object.keys(f.state().published)).toEqual([f.names[0]!]);
  expect(f.state().tags).toEqual({});
  const state = f.state(); state.calls = []; state.failPublish = f.names[1]; f.save(state);
  expect(f.execute('publish-npm-packages.ts').code).toBe(1);
  expect(f.state().tags).toEqual({});
  const partial = f.state(); delete partial.failPublish; partial.calls = []; f.save(partial);
  expect(f.execute('publish-npm-packages.ts').code).toBe(0);
  const calls = f.state().calls;
  expect(calls.filter((args: string[]) => args[0] === 'publish')).toHaveLength(3);
  expect(calls.slice(-4).every((args: string[]) => args[0] === 'dist-tag')).toBe(true);
  expect(Object.keys(f.state().tags)).not.toContain(f.names[0]!);
  const blocked = f.state(); blocked.ciFailure = true; f.save(blocked);
  expect(f.execute('publish-npm-packages.ts', ['--promote-macos'], { ...f.local, ADAPTIVE_AGENT_RELEASE_RUN_ID: '123' }).output).toContain('GitHub must successfully finish');
  const wrongCommit = f.state(); delete wrongCommit.ciFailure; wrongCommit.wrongCiCommit = true; f.save(wrongCommit);
  expect(f.execute('publish-npm-packages.ts', ['--promote-macos'], { ...f.local, ADAPTIVE_AGENT_RELEASE_RUN_ID: '123' }).output).toContain('GitHub must successfully finish');
  const successful = f.state(); delete successful.wrongCiCommit; f.save(successful);
  expect(f.execute('publish-npm-packages.ts', ['--promote-macos'], { ...f.local, ADAPTIVE_AGENT_RELEASE_RUN_ID: '123' }).code).toBe(0);
  expect(Object.values(f.state().tags)).toEqual(Array(5).fill(version.includes('-') ? 'preview' : 'latest'));
  expect(f.state().credentialLeak).toBeUndefined();
  const newer = f.state(); newer.latestOverride = '9.0.0'; newer.calls = []; f.save(newer);
  expect(f.execute('publish-npm-packages.ts', ['--promote-macos'], { ...f.local, ADAPTIVE_AGENT_RELEASE_RUN_ID: '123' }).output).toContain('backward');
  expect(f.state().calls.filter((args: string[]) => args[0] === 'dist-tag')).toEqual([]);
  const conflict = f.state(); conflict.calls = []; conflict.published[f.names[4]!] = 'sha512-different'; delete conflict.published[f.names[0]!]; f.save(conflict);
  expect(f.execute('publish-npm-packages.ts').output).toContain('differs from the retained tarball');
  expect(f.state().calls).toEqual([]);
  const unavailable = f.state(); unavailable.registryError = true; f.save(unavailable);
  expect(f.execute('publish-npm-packages.ts').output).toContain('HTTP 503');
  expect(f.state().calls).toEqual([]);
}, 30_000);

test.each([120_000, 600_000])('publishing submits all missing packages before a shared visibility wait, including visibility at %sms', (delay) => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local).code).toBe(0);
  const state = f.state(); state.calls = [];
  state.visibilityDelays = { [f.names[1]!]: 60_000, [f.names[2]!]: 20_000, [f.names[3]!]: delay, [f.names[4]!]: 10_000 };
  f.save(state);
  const result = f.execute('publish-npm-packages.ts');
  expect(result).toMatchObject({ code: 0 });
  expect(f.state().calls.filter((args: string[]) => args[0] === 'publish')).toHaveLength(4);
  expect(Object.keys(f.state().tags).sort()).toEqual(f.names.slice(1).sort());
  expect(result.output.indexOf(`npm accepted ${f.names[4]}@2.7.9`)).toBeLessThan(result.output.indexOf(`${f.names[1]}@2.7.9: public, matching retained integrity`));
  for (const name of f.names) expect(result.output).toContain(`${name}@2.7.9: public, matching retained integrity`);
  expect(f.state().elapsed).toBe(delay);
}, 30_000);

test('a shared visibility timeout reports verified and pending packages without promotion and resumes without republishing accepted bytes', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local).code).toBe(0);
  const state = f.state(); state.calls = [];
  state.visibilityDelays = { [f.names[1]!]: 600_001, [f.names[3]!]: 610_000, [f.names[4]!]: 30_000 };
  f.save(state);
  const result = f.execute('publish-npm-packages.ts');
  expect(result.code).toBe(1);
  expect(f.state().elapsed).toBe(600_000);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'publish')).toHaveLength(4);
  expect(f.state().tags).toEqual({});
  expect(result.output).toContain(`${f.names[4]}@2.7.9: public, matching retained integrity`);
  expect(result.output).toContain(`Still pending: ${f.names[1]}@2.7.9, ${f.names[3]}@2.7.9`);
  expect(result.output).toContain('do not rebuild');
  const resumed = f.state(); resumed.elapsed = 610_000; resumed.calls = []; f.save(resumed);
  expect(f.execute('publish-npm-packages.ts').code).toBe(0);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'publish')).toEqual([]);
  expect(Object.keys(f.state().tags).sort()).toEqual(f.names.slice(1).sort());
}, 30_000);

test.each(['2.7.9', '2.8.0-preview.10'])('promotion of %s waits for delayed tags together before reporting success, including local macOS', (version) => {
  const f = fixture(version); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  const manifest = JSON.parse(readFileSync(resolve(f.path, 'dist/npm-tarballs/release-manifest.json'), 'utf8'));
  const state = f.state(); state.calls = [];
  state.published = Object.fromEntries(manifest.packages.map((item: { name: string; integrity: string }) => [item.name, item.integrity]));
  state.staleTag = version.includes('-') ? null : '1.0.0';
  state.promotionDelays = { [f.names[0]!]: 30_000, [f.names[1]!]: 10_000, [f.names[2]!]: 600_000, [f.names[3]!]: 40_000, [f.names[4]!]: 20_000 };
  f.save(state);
  const result = f.execute('publish-npm-packages.ts');
  expect(result).toMatchObject({ code: 0 });
  const channel = version.includes('-') ? 'preview' : 'latest';
  for (const name of f.names.slice(1)) expect(result.output).toContain(`${name}: ${channel} = ${version}, verified.`);
  expect(result.output).toContain(`Pending ${channel} tags: ${f.names[2]}`);
  expect(result.output).toContain(`verified and promoted to ${channel}`);
  expect(f.state().elapsed).toBe(600_000);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'publish')).toEqual([]);
  expect(f.state().tags[f.names[0]!]).toBeUndefined();
  const promoted = f.execute('publish-npm-packages.ts', ['--promote-macos'], { ...f.local, ADAPTIVE_AGENT_RELEASE_RUN_ID: '123' });
  expect(promoted).toMatchObject({ code: 0, output: expect.stringContaining(`${f.names[0]}: ${channel} = ${version}, verified.`) });
  expect(f.state().elapsed).toBe(630_000);
  expect(f.state().credentialLeak).toBeUndefined();
}, 30_000);

test('promotion timeout reports pending tags without claiming success, and retries without publishing packages', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  const manifest = JSON.parse(readFileSync(resolve(f.path, 'dist/npm-tarballs/release-manifest.json'), 'utf8'));
  const state = f.state(); state.calls = [];
  state.published = Object.fromEntries(manifest.packages.map((item: { name: string; integrity: string }) => [item.name, item.integrity]));
  state.promotionDelays = { [f.names[2]!]: 600_001, [f.names[3]!]: 610_000, [f.names[4]!]: 20_000 };
  state.staleTag = '1.0.0'; f.save(state);
  const result = f.execute('publish-npm-packages.ts');
  expect(result.code).toBe(1);
  expect(result.output).toContain(`${f.names[4]}: latest = 2.7.9, verified.`);
  expect(result.output).toContain(`Pending latest tags: ${f.names[2]}, ${f.names[3]}`);
  expect(result.output).toContain('Resume this release');
  expect(result.output).not.toContain('verified and promoted');
  expect(f.state().elapsed).toBe(600_000);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'dist-tag')).toHaveLength(4);
  const resumed = f.state(); resumed.promotionDelays = {}; resumed.calls = []; f.save(resumed);
  expect(f.execute('publish-npm-packages.ts').code).toBe(0);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'publish')).toEqual([]);

  const superseded = f.state(); superseded.elapsed = 0; superseded.calls = [];
  superseded.promotionDelays = { [f.names[2]!]: 60_000 }; superseded.newerTagAt = 10_000; f.save(superseded);
  const advanced = f.execute('publish-npm-packages.ts');
  expect(advanced.code).toBe(1);
  expect(advanced.output).toContain('advanced to 9.0.0');
  expect(advanced.output).not.toContain('verified and promoted');
  expect(f.state().elapsed).toBe(10_000);
  expect(f.state().calls.filter((args: string[]) => args[0] === 'dist-tag')).toHaveLength(4);
}, 30_000);

test('local publishing requires a token and successful macOS smoke; CI cannot fill in a missing macOS package', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--check-local'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--check-local'], { ...f.local, NODE_AUTH_TOKEN: '' }).output).toContain('Set NODE_AUTH_TOKEN locally');
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local).output).toContain('Missing or stale local macOS');
  const failed = f.state(); failed.failSmoke = true; f.save(failed);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(1);
  expect(f.execute('publish-npm-packages.ts', ['--validate-macos']).code).toBe(1);
  const fixed = f.state(); delete fixed.failSmoke; f.save(fixed);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts').output).toContain('macOS package must already be published locally');
  expect(f.state().published).toEqual({});
  const delayed = f.state(); delayed.visibilityDelays = { [f.names[0]!]: 60_000 }; f.save(delayed);
  const published = f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local);
  expect(published).toMatchObject({ code: 0, output: expect.stringContaining(`${f.names[0]}@2.7.9: public, matching retained integrity`) });
  expect(Object.keys(f.state().published)).toEqual([f.names[0]!]);
  expect(f.state().tags).toEqual({});
  expect(f.state().credentialLeak).toBeUndefined();
}, 30_000);

test('bundle transport pins exact bytes and rejects changed digests and unsafe paths before extraction', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('release-bundle.ts', ['--stage']).code).toBe(0);
  const archive = resolve(f.path, 'dist/release-bundle-v2.7.9.tar.gz');
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  expect(f.execute('release-bundle.ts', ['--import'], { ADAPTIVE_AGENT_BUNDLE_SHA256: '0'.repeat(64) }).output).toContain('differs from the dispatched digest');
  expect(f.execute('release-bundle.ts', ['--import'], { ADAPTIVE_AGENT_BUNDLE_SHA256: digest }).code).toBe(0);
  expect(f.execute('release-bundle.ts', ['--stage']).code).toBe(0);
  rmSync(archive);
  const installer = readFileSync(resolve(f.path, 'dist/release/install.sh'));
  rmSync(resolve(f.path, 'dist/release/install.sh'));
  symlinkSync('install.ps1', resolve(f.path, 'dist/release/install.sh'));
  const tar = Bun.spawnSync(['tar', '-czf', archive, '-C', resolve(f.path, 'dist'), 'release', 'npm-tarballs'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  expect(tar.exitCode).toBe(0);
  rmSync(resolve(f.path, 'dist/release/install.sh'));
  writeFileSync(resolve(f.path, 'dist/release/install.sh'), installer);
  expect(f.execute('release-bundle.ts', ['--stage']).output).toContain('never links');
}, 30_000);

test('retained bundle staging verifies GitHub digests without downloading and falls back only when absent', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('release-bundle.ts', ['--stage']).code).toBe(0);
  const name = 'release-bundle-v2.7.9.tar.gz';
  const archive = readFileSync(resolve(f.path, 'dist', name));
  const digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
  const matching = f.state(); matching.release.assets[0].digest = digest; matching.failDownload = true; f.save(matching);
  const verified = f.execute('release-bundle.ts', ['--stage']);
  expect(verified.code).toBe(0);
  expect(verified.output).toContain('recorded SHA-256');

  const mismatch = f.state(); mismatch.release.assets[0].digest = `sha256:${'0'.repeat(64)}`; f.save(mismatch);
  expect(f.execute('release-bundle.ts', ['--stage'])).toMatchObject({ code: 1, output: expect.stringContaining('different bundle') });
  expect(readFileSync(resolve(f.path, 'remote', name))).toEqual(archive);
  const invalid = f.state(); invalid.release.assets[0].digest = 'sha256:invalid'; f.save(invalid);
  expect(f.execute('release-bundle.ts', ['--stage'])).toMatchObject({ code: 1, output: expect.stringContaining('unsupported or malformed') });

  const absent = f.state(); absent.release.assets[0].digest = null; f.save(absent);
  expect(f.execute('release-bundle.ts', ['--stage'])).toMatchObject({ code: 1, output: expect.stringContaining('downloading a temporary copy') });
  delete absent.failDownload; delete absent.release.assets[0].digest; f.save(absent);
  expect(f.execute('release-bundle.ts', ['--stage']).code).toBe(0);
  f.write(`remote/${name}`, 'changed remote bundle');
  expect(f.execute('release-bundle.ts', ['--stage'])).toMatchObject({ code: 1, output: expect.stringContaining('different bundle') });
  expect(readFileSync(resolve(f.path, 'remote', name), 'utf8')).toBe('changed remote bundle');
}, 30_000);

test('resume isolates release artifacts from stale builds and stops after staging or CI failure', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  cpSync(resolve(f.path, 'dist/npm-tarballs'), resolve(f.path, 'dist/releases/v2.7.9/npm-tarballs'), { recursive: true });
  cpSync(resolve(f.path, 'dist/release'), resolve(f.path, 'dist/releases/v2.7.9/release'), { recursive: true });
  f.write('dist/npm-tarballs/release-manifest.json', 'stale build output');
  const blocked = f.state(); blocked.calls = []; blocked.failStage = true; f.save(blocked);
  expect(f.execute('release.ts', ['resume', 'v2.7.9', '--push'], f.local).code).toBe(1);
  expect(f.state().calls.some((args: string[]) => args.includes('--publish-macos'))).toBe(false);
  const failed = f.state(); delete failed.failStage; failed.ciFailure = true; failed.calls = []; f.save(failed);
  expect(f.execute('release.ts', ['resume', 'v2.7.9', '--push'], f.local).code).toBe(1);
  expect(f.state().calls.some((args: string[]) => args.includes('--promote-macos'))).toBe(false);
  const successful = f.state(); delete successful.ciFailure; successful.calls = []; f.save(successful);
  const result = f.execute('release.ts', ['resume', 'v2.7.9', '--push'], f.local);
  expect(result.code).toBe(0);
  expect(result.output).toContain('All five package channels are aligned');
  const calls: string[][] = f.state().calls;
  expect(calls.some(args => args.includes('--promote-macos'))).toBe(true);
  expect(calls.some(args => args.includes('--prepare') || args.includes('build-release-assets.sh'))).toBe(false);
  expect(readFileSync(resolve(f.path, 'dist/npm-tarballs/release-manifest.json'), 'utf8')).toBe('stale build output');
  expect(f.git('status', '--porcelain')).toBe('');
  expect(f.state().credentialLeak).toBeUndefined();
}, 30_000);

test('recovery verifies the original bundle from updated main without builds or publication in dry-run', () => {
  const f = fixture(); f.packages();
  expect(f.execute('publish-npm-packages.ts', ['--prepare']).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--macos-smoke'], f.local).code).toBe(0);
  expect(f.execute('publish-npm-packages.ts', ['--publish-macos'], f.local).code).toBe(0);
  expect(f.execute('release-bundle.ts', ['--stage']).code).toBe(0);
  const name = 'release-bundle-v2.7.9.tar.gz';
  const archive = readFileSync(resolve(f.path, 'dist', name));
  const digest = createHash('sha256').update(archive).digest('hex');
  mkdirSync(resolve(f.path, 'dist/releases/v2.7.9'), { recursive: true });
  writeFileSync(resolve(f.path, 'dist/releases/v2.7.9', name), archive);
  // Current tooling and package version differ from the immutable artifact source.
  f.write('packages/cli/package.json', JSON.stringify({ name: '@adaptive-agent/cli', version: '2.7.10' }));
  f.git('add', '.'); f.git('commit', '-m', 'reviewed recovery tooling');
  const state = f.state(); state.toolingCommit = f.git('rev-parse', 'HEAD'); state.recovery = true;
  state.release.assets[0].digest = `sha256:${digest}`; state.failDownload = true; state.calls = []; f.save(state);
  const args = ['recover', 'v2.7.9', '--bundle-sha256', digest];
  const result = f.execute('release.ts', [...args, '--dry-run'], f.local);
  expect(result.code).toBe(0);
  expect(result.output).toContain('Recovery validation passed');
  expect(result.output).toContain('no download needed');
  expect(result.output).toContain('@adaptive-agent/cli-darwin-arm64@2.7.9: public, matching retained integrity');
  expect(result.output).toContain('@adaptive-agent/cli@2.7.9: not publicly visible');
  expect(f.state().calls.some((call: string[]) => call.includes('publish') || call.includes('dist-tag') || call.includes('workflow') || call.includes('--prepare') || call.includes('run'))).toBe(false);
  expect(readFileSync(resolve(f.path, 'dist/releases/v2.7.9', name))).toEqual(archive);
  expect(f.git('status', '--porcelain')).toBe('');
  expect(f.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  expect(f.state().credentialLeak).toBeUndefined();

  const mismatch = f.state(); mismatch.release.assets[0].digest = `sha256:${'0'.repeat(64)}`; f.save(mismatch);
  expect(f.execute('release.ts', [...args, '--push'], f.local).output).toContain('differs from the dispatched digest');
  const conflict = f.state(); conflict.release.assets[0].digest = `sha256:${digest}`; conflict.published[f.names[0]!] = 'sha512-conflicting'; f.save(conflict);
  expect(f.execute('release.ts', [...args, '--push'], f.local).output).toContain('differs from the retained tarball');
  expect(f.state().calls.some((call: string[]) => call.includes('workflow') || call.includes('publish') || call.includes('dist-tag'))).toBe(false);

  const valid = f.state();
  valid.published[f.names[0]!] = JSON.parse(readFileSync(resolve(f.path, 'dist/npm-tarballs/release-manifest.json'), 'utf8')).packages[0].integrity;
  valid.title = `release v2.7.9 bundle ${digest}`; valid.ciFailure = true; valid.calls = []; f.save(valid);
  expect(f.execute('release.ts', [...args, '--push'], f.local).code).toBe(1);
  expect(f.state().calls.some((call: string[]) => call.includes('--promote-macos'))).toBe(false);
  const finished = f.state(); finished.ciFailure = false; finished.calls = []; f.save(finished);
  expect(f.execute('release.ts', [...args, '--push'], f.local)).toMatchObject({ code: 0, output: expect.stringContaining('Recovery completed for v2.7.9') });
  const calls: string[][] = f.state().calls;
  expect(calls).toContainEqual(['gh', 'workflow', 'run', 'release.yml', '--repo', 'ugmurthy/adaptiveAgent', '--ref', 'main', '-f', 'recovery_tag=v2.7.9', '-f', `tooling_commit=${state.toolingCommit}`, '-f', `bundle_sha256=${digest}`]);
  expect(calls.filter(call => call[0] === 'dist-tag')).toEqual([['dist-tag', 'add', '@adaptive-agent/cli-darwin-arm64@2.7.9', 'latest', '--registry', 'https://registry.npmjs.org', '--userconfig', expect.any(String)]]);
  expect(calls.some(call => call.includes('--publish-macos') || call[0] === 'publish' || call.includes('--prepare') || call.includes('--stage') || call[0] === 'run')).toBe(false);
  for (const field of ['wrongTitle', 'wrongWorkflow', 'wrongCiCommit']) {
    const wrong = f.state(); wrong[field] = true; wrong.calls = []; f.save(wrong);
    expect(f.execute('release.ts', [...args, '--push'], f.local).code).toBe(1);
    expect(f.state().calls.some((call: string[]) => call[0] === 'dist-tag')).toBe(false);
    delete wrong[field]; f.save(wrong);
  }
  expect(f.state().credentialLeak).toBeUndefined();
  expect(readFileSync(resolve(f.path, 'dist/releases/v2.7.9', name))).toEqual(archive);
  expect(f.git('status', '--porcelain')).toBe('');
}, 30_000);

test('recovery CI requires the reviewed tooling SHA, default-branch workflow identity, source tag, and digest', () => {
  const f = fixture();
  const env = {
    ADAPTIVE_AGENT_RECOVERY_TAG: 'v2.7.9', ADAPTIVE_AGENT_RECOVERY_BRANCH: 'main',
    ADAPTIVE_AGENT_RELEASE_TOOLING_COMMIT: f.git('rev-parse', 'HEAD'), ADAPTIVE_AGENT_BUNDLE_SHA256: 'a'.repeat(64),
    GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main', GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: f.git('rev-parse', 'HEAD'), GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: 'ugmurthy/adaptiveAgent/.github/workflows/release.yml@refs/heads/main',
  };
  expect(f.execute('publish-npm-packages.ts', ['--check'], env).code).toBe(0);
  for (const override of [
    { GITHUB_REF: 'refs/heads/unreviewed' }, { GITHUB_SHA: 'b'.repeat(40) },
    { ADAPTIVE_AGENT_RELEASE_TOOLING_COMMIT: 'b'.repeat(40), GITHUB_SHA: 'b'.repeat(40) },
    { GITHUB_WORKFLOW_REF: 'ugmurthy/adaptiveAgent/.github/workflows/other.yml@refs/heads/main' },
    { GITHUB_EVENT_NAME: 'push' }, { ADAPTIVE_AGENT_BUNDLE_SHA256: '' },
    { ADAPTIVE_AGENT_RECOVERY_TAG: 'v2.7.8' }, { NODE_AUTH_TOKEN: 'do-not-fallback' },
  ]) expect(f.execute('publish-npm-packages.ts', ['--check'], { ...env, ...override }).code).toBe(1);
  expect(f.state().published).toEqual({});
  expect(f.state().tags).toEqual({});
});
