import { afterEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { root } from './release-common.js';

const fixtures: string[] = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

const secrets = {
  stdout: 'STDOUT_CREDENTIAL_SENTINEL_7d902',
  stderr: 'STDERR_CREDENTIAL_SENTINEL_65be1',
  environment: 'ENV_AUTH_SENTINEL_c815a',
  argument: 'ARG_TOKEN_SENTINEL_21c6f',
  url: 'https://private-registry.invalid/URL_SENTINEL_741af',
  log: 'DEBUG_LOG_SENTINEL_f3d81.log',
};

interface Diagnostic {
  command: string;
  subcommand: string;
  exitCode: number;
  codes: string[];
  httpStatuses: number[];
  reason: string;
  explanation: string;
}

function fixture() {
  const base = resolve(root, '.amp/in/orb-backup');
  mkdirSync(base, { recursive: true });
  const path = mkdtempSync(resolve(base, 'npm-diagnostics-test-'));
  fixtures.push(path);
  for (const directory of ['scripts', 'packages/cli', 'bin', 'work']) mkdirSync(resolve(path, directory), { recursive: true });
  cpSync(resolve(root, 'scripts/release-common.ts'), resolve(path, 'scripts/release-common.ts'));
  writeFileSync(resolve(path, 'packages/cli/package.json'), JSON.stringify({ version: '0.1.56' }));
  // Real disposable executable, not a spawn mock: public run resolves npm through PATH.
  const fake = resolve(path, 'bin/fake-npm.ts');
  writeFileSync(fake, `
    process.stdout.write(process.env.FAKE_NPM_STDOUT ?? '');
    process.stderr.write(process.env.FAKE_NPM_STDERR ?? '');
    if (process.env.FAKE_NPM_EXIT !== '0') {
      process.stdout.write(process.env.NODE_AUTH_TOKEN ?? '');
      process.stderr.write(process.env.NPM_TOKEN ?? '');
    }
    process.exit(Number(process.env.FAKE_NPM_EXIT ?? '17'));
  `);
  if (process.platform === 'win32') {
    writeFileSync(resolve(path, 'bin/npm.cmd'), `@"${process.execPath}" "%~dp0fake-npm.ts" %*\r\n`);
  } else {
    // Shell quoting also handles a workspace or Bun path containing spaces.
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(resolve(path, 'bin/npm'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`, { mode: 0o755 });
  }
  writeFileSync(resolve(path, 'driver.ts'), `
    import { run } from './scripts/release-common.ts';
    try {
      console.log(run(JSON.parse(process.argv[2]), { capture: true, cwd: process.env.FAKE_NPM_CWD, env: process.env }));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `);
  const reportsPath = resolve(path, '.amp/in/orb-backup/npm-diagnostics');
  const execute = (stderr: string, stdout = '', args = ['npm', 'publish', secrets.argument], exit = 17) => {
    const result = Bun.spawnSync([process.execPath, resolve(path, 'driver.ts'), JSON.stringify(args)], {
      cwd: path,
      env: {
        ...process.env,
        PATH: `${resolve(path, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        NODE_AUTH_TOKEN: secrets.environment,
        NPM_TOKEN: secrets.environment,
        FAKE_NPM_CWD: resolve(path, 'work'),
        FAKE_NPM_STDOUT: exit ? `${stdout}\n${secrets.stdout}` : stdout,
        FAKE_NPM_STDERR: exit ? `${stderr}\n${secrets.stderr}\n${secrets.url}\n${secrets.log}` : stderr,
        FAKE_NPM_EXIT: String(exit),
      },
      stdout: 'pipe', stderr: 'pipe',
    });
    return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const reports = (): Diagnostic[] => existsSync(reportsPath)
    ? readdirSync(reportsPath).map((name) => {
      expect(name).toMatch(/^[a-f0-9-]+\.json$/);
      const text = readFileSync(resolve(reportsPath, name), 'utf8');
      assertConfidential(text);
      const report = JSON.parse(text) as Diagnostic;
      expect(Object.keys(report).sort()).toEqual(['command', 'subcommand', 'exitCode', 'codes', 'httpStatuses', 'reason', 'explanation'].sort());
      return report;
    }) : [];
  return { execute, reports, reportsPath, fake };
}

function assertConfidential(value: string) {
  for (const secret of Object.values(secrets)) expect(value).not.toContain(secret);
}

test.each([
  ['E401', 401, 'authentication'],
  ['E403', 403, 'permissions'],
  ['E404', 404, 'visibility'],
  ['E409', 409, 'already holds'],
  ['E429', 429, 'rate limit'],
] as const)('captured npm failure exposes safe %s diagnostics without credentials', (code, status, explanation) => {
  const f = fixture();
  const result = f.execute(`npm error code ${code}\nnpm error ${status} private registry response`);
  expect(result.exit).toBe(1);
  expect(result.stdout).toBe('');
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('npm publish failed (exit 17)');
  expect(result.stderr).toContain(code);
  expect(result.stderr).toContain(`HTTP status: ${status}`);
  expect(result.stderr).toContain(explanation);
  expect(result.stderr).toContain('.amp/in/orb-backup/npm-diagnostics/');
  expect(result.stderr).not.toContain('private registry response');
  const reports = f.reports();
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ command: 'npm', subcommand: 'publish', exitCode: 17, codes: [code], httpStatuses: [status], reason: 'npm-failure' });
  expect(reports[0]!.explanation).toContain(explanation);
});

test('staged-version conflict gives static recovery guidance without the raw version or registry response', () => {
  const f = fixture();
  const result = f.execute('npm ERR! code E409\nnpm ERR! 409 Conflict - PUT https://private.invalid - Cannot publish over previously staged version "PRIVATE_VERSION_SENTINEL".');
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('Staged-version conflict');
  expect(result.stderr).toContain('npm stage list');
  expect(result.stderr).toContain('automated review');
  expect(result.stderr).not.toContain('PRIVATE_VERSION_SENTINEL');
  expect(result.stderr).not.toContain('https://private.invalid');
  const [report] = f.reports();
  expect(report).toMatchObject({ codes: ['E409'], httpStatuses: [409], reason: 'staged-version-conflict' });
  expect(JSON.stringify(report)).not.toContain('PRIVATE_VERSION_SENTINEL');
  expect(JSON.stringify(report)).not.toContain('https://private.invalid');
});

test('stage-only policy detects E_STAGE_REQUIRED inside a message and a numeric HTTP status', () => {
  const f = fixture();
  const result = f.execute('npm error 403 Forbidden - E_STAGE_REQUIRED: PRIVATE_POLICY_SENTINEL');
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('npm stage publish');
  expect(result.stderr).not.toContain('PRIVATE_POLICY_SENTINEL');
  const [report] = f.reports();
  expect(report).toMatchObject({ codes: ['E_STAGE_REQUIRED'], httpStatuses: [403] });
  expect(JSON.stringify(report)).not.toContain('PRIVATE_POLICY_SENTINEL');
});

test('JSON stdout supplies allowlisted codes and numeric status without exposing its other fields', () => {
  const f = fixture();
  const result = f.execute('', JSON.stringify({ error: { code: 'EAI_AGAIN', statusCode: 503, summary: secrets.stdout } }));
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('DNS resolution');
  expect(f.reports()[0]).toMatchObject({ codes: ['EAI_AGAIN'], httpStatuses: [503] });
});

test('unknown errors and malformed subcommands do not expose arbitrary codes, arguments, or output', () => {
  const f = fixture();
  const result = f.execute('npm error code E_UNRECOGNIZED_PRIVATE_SENTINEL\nRAW_UNKNOWN_SENTINEL', '', ['npm', secrets.argument, '--token', secrets.argument]);
  expect(result.exit).toBe(1);
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('npm unknown failed (exit 17)');
  expect(result.stderr).toContain('raw output was withheld');
  expect(result.stderr).not.toContain('E_UNRECOGNIZED_PRIVATE_SENTINEL');
  expect(result.stderr).not.toContain('RAW_UNKNOWN_SENTINEL');
  const [report] = f.reports();
  expect(report).toMatchObject({ subcommand: 'unknown', codes: [], httpStatuses: [], reason: 'npm-failure' });
  expect(JSON.stringify(report)).not.toContain('E_UNRECOGNIZED_PRIVATE_SENTINEL');
  expect(JSON.stringify(report)).not.toContain('RAW_UNKNOWN_SENTINEL');
});

test('captured non-npm failures retain the original confidential error and create no diagnostic', () => {
  const f = fixture();
  const result = f.execute('npm error code E401', '', [process.execPath, f.fake]);
  expect(result.exit).toBe(1);
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('failed (exit 17). Check authentication, permissions, and connectivity.');
  expect(result.stderr).not.toContain('E401');
  expect(f.reports()).toEqual([]);
});

test('successful captured npm stdout is still trimmed and does not create a failure report', () => {
  const f = fixture();
  const result = f.execute('ignored successful stderr', '  11.21.0\n', ['npm', '--version'], 0);
  expect(result).toEqual({ exit: 0, stdout: '11.21.0\n', stderr: '' });
  expect(f.reports()).toEqual([]);
});

test('a failed report write preserves the original npm failure without filesystem details', () => {
  const f = fixture();
  mkdirSync(resolve(f.reportsPath, '..'), { recursive: true });
  writeFileSync(f.reportsPath, secrets.environment);
  const result = f.execute('npm error code E401');
  expect(result.exit).toBe(1);
  assertConfidential(result.stderr);
  expect(result.stderr).toContain('npm publish failed (exit 17)');
  expect(result.stderr).toContain('E401');
  expect(result.stderr).toContain('Safe diagnostic could not be saved.');
  expect(result.stderr).not.toContain('EEXIST');
});
