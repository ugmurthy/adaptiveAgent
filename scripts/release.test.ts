import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { root } from './release-common.js';

const fixtures: string[] = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture(version = '2.7.9') {
  const base = resolve(root, '.amp/in/orb-backup');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(resolve(base, 'release-test-'));
  fixtures.push(path);
  const write = (name: string, data: string) => { mkdirSync(dirname(resolve(path, name)), { recursive: true }); writeFileSync(resolve(path, name), data); };
  for (const file of ['release.ts', 'release-common.ts', 'publish-npm-packages.ts']) {
    mkdirSync(resolve(path, 'scripts'), { recursive: true });
    cpSync(resolve(root, 'scripts', file), resolve(path, 'scripts', file));
  }
  write('packages/cli/package.json', JSON.stringify({ name: '@adaptive-agent/cli', version }));
  write('bun.lock', 'fixture workspace version');
  write('.gitignore', 'dist/\nstate.json\nmock.ts\n');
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
    import { readFileSync, writeFileSync } from 'node:fs';
    const path = ${JSON.stringify(statePath)};
    const load = () => JSON.parse(readFileSync(path, 'utf8'));
    const save = (value) => writeFileSync(path, JSON.stringify(value));
    const original = Bun.spawnSync;
    const result = (value = '', code = 0) => ({ exitCode: code, stdout: Buffer.from(value), stderr: Buffer.alloc(0), success: code === 0 });
    Bun.spawnSync = (argv, options) => {
      const args = Array.isArray(argv) ? argv : argv.cmd;
      const state = load();
      if (args[0] === 'gh') {
        if (args[1] === 'repo') return result(JSON.stringify({nameWithOwner: 'ugmurthy/adaptiveAgent', defaultBranchRef: {name: 'main'}}));
        if (args[1] === 'variable') return result(JSON.stringify(state.notReady ? [] : [{name: 'NPM_TRUSTED_PUBLISHING_READY', value: 'true'}]));
        if (args[1] === 'api') return result(state.protected ? 'true' : 'false');
        if (args[1] === 'auth') return result();
        throw Error('Unexpected gh operation');
      }
      if (args[0] === 'git' && args[1] === 'ls-remote') return result(args.includes('--tags') ? 'old refs/tags/v2.7.8' : ${JSON.stringify(commit + '\trefs/heads/main')});
      if (args[0] === 'git' && args[1] === 'push') {
        if (!args.includes('--atomic')) throw Error('A release push must be atomic');
        state.calls.push(args); save(state); return result();
      }
      if (args[0] === 'bun') {
        if (args[1] === 'install') { writeFileSync(${JSON.stringify(resolve(path, 'bun.lock'))}, 'updated workspace version'); return result(); }
        if (args[1] === 'run') return result();
        if (args[1] === 'packages/cli/dist/adaptive-agent.js') return result(JSON.stringify({version: JSON.parse(readFileSync(${JSON.stringify(resolve(path, 'packages/cli/package.json'))}, 'utf8')).version}));
        throw Error('Unexpected bun operation');
      }
      if (args[0] === 'node' && args[1] === '--version') return result('v24.16.0');
      if (args[0] === 'npm') {
        if (args[1] === '--version') return result('11.21.0');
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
        if (args[1] === 'dist-tag') { state.tags[args[3].slice(0, args[3].lastIndexOf('@'))] = args[4]; save(state); return result(); }
        if (args[1] !== 'pack') throw Error('Unexpected npm operation');
      }
      return original(argv, options);
    };
    globalThis.fetch = async (url) => {
      const state = load();
      if (state.registryError) return new Response('', {status: 503});
      const parts = new URL(url).pathname.slice(1).split('/');
      const name = decodeURIComponent(parts[0]);
      if (parts[1]) return state.published[name] ? Response.json({ dist: {integrity: state.published[name]} }) : new Response('', {status: 404});
      return Response.json({versions: {[state.known[name]]: {}}, 'dist-tags': { [state.tags[name] || 'latest']: ${JSON.stringify(version)} }});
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
  return { path, write, execute, packages, names, save, state: () => JSON.parse(readFileSync(statePath, 'utf8')), git };
}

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
  expect(result.output).toContain('Release started');
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(resolve(f.path, 'packages/cli/package.json'), 'utf8')).version).toBe('2.7.12');
  expect(f.git('rev-parse', 'v2.7.12^{commit}')).toBe(f.git('rev-parse', 'HEAD'));
  expect(f.git('status', '--porcelain')).toBe('');
  expect(f.state().calls).toEqual([['git', 'push', '--atomic', 'origin', 'HEAD:refs/heads/main', 'refs/tags/v2.7.12']]);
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
  const state = f.state(); state.calls = []; state.failPublish = f.names[1]; f.save(state);
  expect(f.execute('publish-npm-packages.ts').code).toBe(1);
  expect(f.state().tags).toEqual({});
  const partial = f.state(); delete partial.failPublish; partial.calls = []; f.save(partial);
  expect(f.execute('publish-npm-packages.ts').code).toBe(0);
  const calls = f.state().calls;
  expect(calls.filter((args: string[]) => args[0] === 'publish')).toHaveLength(3);
  expect(calls.slice(-5).every((args: string[]) => args[0] === 'dist-tag')).toBe(true);
  expect(Object.values(f.state().tags)).toEqual(Array(5).fill(version.includes('-') ? 'preview' : 'latest'));
  const conflict = f.state(); conflict.calls = []; conflict.published[f.names[4]!] = 'sha512-different'; delete conflict.published[f.names[0]!]; f.save(conflict);
  expect(f.execute('publish-npm-packages.ts').output).toContain('differs from the retained tarball');
  expect(f.state().calls).toEqual([]);
  const unavailable = f.state(); unavailable.registryError = true; f.save(unavailable);
  expect(f.execute('publish-npm-packages.ts').output).toContain('HTTP 503');
  expect(f.state().calls).toEqual([]);
}, 30_000);
