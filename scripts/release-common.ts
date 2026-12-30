import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Recovery runs current tooling against the immutable tagged source, never rebuilt source.
export const root = resolve(process.env.ADAPTIVE_AGENT_RELEASE_ROOT ?? resolve(import.meta.dir, '..'));
export const repository = 'ugmurthy/adaptiveAgent';
export const registry = 'https://registry.npmjs.org';
export const packageDirectories = ['cli-darwin-arm64', 'cli-linux-arm64', 'cli-linux-x64', 'cli-win32-x64', 'cli'] as const;
export const version: string = JSON.parse(readFileSync(resolve(root, 'packages/cli/package.json'), 'utf8')).version;

export function releaseAssetNames(tag: string): string[] {
  return ['darwin-arm64', 'linux-arm64', 'linux-x64', 'windows-x64'].flatMap((target) =>
    ['', '-runtime'].map((suffix) => `adaptive-agent${suffix}-${tag}-${target}.${target === 'windows-x64' ? 'zip' : 'tar.gz'}`),
  ).concat(['install.sh', 'install.ps1', 'checksums.txt']);
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function validVersion(value: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/.test(value);
}

export function releaseTag(): string {
  if (!validVersion(version)) throw new Error(`Invalid CLI manifest version: ${version}`);
  const expected = `v${version}`;
  for (const supplied of [process.env.ADAPTIVE_AGENT_RELEASE_TAG, process.env.ADAPTIVE_AGENT_RECOVERY_TAG,
    process.env.ADAPTIVE_AGENT_RECOVERY_TAG ? undefined : process.env.GITHUB_REF_NAME]) {
    if (supplied && supplied !== expected) throw new Error(`Release tag ${supplied} does not match CLI manifest ${expected}. Use bun run release to prepare a release.`);
  }
  return expected;
}

const npmErrorExplanations = {
  E400: 'Check the package metadata and npm command syntax.',
  E401: 'Check npm authentication or the trusted publishing identity.',
  E403: 'Check package write permissions, trusted publishing configuration, and two-factor authentication requirements.',
  E404: 'Check package existence, scope access, and registry visibility; a pending version may not be visible yet.',
  E409: 'Check whether npm already holds this version before retrying publication.',
  E429: 'The registry rate limit was reached; wait before retrying.',
  E500: 'The registry reported a server error; check registry health before retrying.',
  E502: 'The registry reported a gateway error; check registry health before retrying.',
  E503: 'The registry is unavailable; check registry health before retrying.',
  E504: 'The registry gateway timed out; check registry health before retrying.',
  E_STAGE_REQUIRED: 'This credential requires staged publishing. Use npm stage publish and have a maintainer review and approve the stage with two-factor authentication.',
  ENEEDAUTH: 'Authenticate with npm or configure the trusted publishing identity.',
  EOTP: 'A maintainer must satisfy the npm two-factor authentication requirement.',
  EPUBLISHCONFLICT: 'Check the existing version and retained tarball integrity; published versions cannot be overwritten.',
  EPRIVATE: 'Check whether the package is intentionally marked private before publishing.',
  EUSAGE: 'Check the npm command syntax.',
  EINTEGRITY: 'Verify the retained tarball and registry integrity before retrying.',
  ETARGET: 'Check the requested package version and registry visibility.',
  ENOTFOUND: 'Check DNS resolution and registry connectivity.',
  EAI_AGAIN: 'DNS resolution temporarily failed; check connectivity before retrying.',
  ECONNRESET: 'The connection was reset; check registry connectivity before retrying.',
  ECONNREFUSED: 'The connection was refused; check registry connectivity and proxy configuration.',
  ETIMEDOUT: 'The request timed out; check registry connectivity before retrying.',
} as const;

function npmFailure(args: string[], exitCode: number, stdout: Uint8Array, stderr: Uint8Array): Error {
  // Treat both streams as hostile. Only enum values, numbers, and static text may leave this function.
  const output = `${Buffer.from(stdout).toString()}\n${Buffer.from(stderr).toString()}`;
  const codes = (Object.keys(npmErrorExplanations) as (keyof typeof npmErrorExplanations)[])
    .filter((code) => new RegExp(`\\b${code}\\b`).test(output));
  const httpStatuses = new Set<number>();
  for (const code of codes) if (/^E[45]\d{2}$/.test(code)) httpStatuses.add(Number(code.slice(1)));
  for (const match of output.matchAll(/(?:\bnpm (?:error|ERR!)\s+|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?:Code)?["']?\s*[:=]\s*)([45]\d{2})\b/gi)) {
    httpStatuses.add(Number(match[1]));
  }
  const stagedConflict = /\bcannot publish over previously staged version\b/i.test(output);
  const explanation = stagedConflict
    ? 'Staged-version conflict: npm already holds this version, possibly pending automated review. Do not republish or bump the version just to bypass it. Check npm view for visibility and have a maintainer inspect npm stage list; approve only a verified matching stage. If no stage is listed, wait for registry review and contact npm support if it remains unavailable.'
    : codes.length
      ? [...new Set(codes.map((code) => npmErrorExplanations[code]))].join(' ')
      : 'Check npm authentication, package permissions, trusted publishing configuration, and registry connectivity. No recognized npm error code was found; raw output was withheld.';
  // Even args[1] can contain secrets when the invocation is malformed.
  const subcommand = ['publish', 'pack', 'view', 'whoami', 'dist-tag', 'stage', 'access', 'ping', '--version'].includes(args[1] ?? '')
    ? args[1]! : 'unknown';
  const diagnostic = { command: 'npm', subcommand, exitCode, codes, httpStatuses: [...httpStatuses].sort((a, b) => a - b), reason: stagedConflict ? 'staged-version-conflict' : 'npm-failure', explanation };
  let report: string;
  try {
    const directory = '.amp/in/orb-backup/npm-diagnostics';
    const destination = resolve(process.env.ADAPTIVE_AGENT_NPM_DIAGNOSTICS_DIR ?? resolve(root, directory));
    mkdirSync(destination, { recursive: true });
    const filename = `${randomUUID()}.json`;
    writeFileSync(resolve(destination, filename), JSON.stringify(diagnostic, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    report = ` Safe diagnostic: ${directory}/${filename}.`;
  } catch {
    // Filesystem errors can include private paths; do not interpolate them either.
    report = ' Safe diagnostic could not be saved.';
  }
  return new Error(`npm ${subcommand} failed (exit ${exitCode}). Codes: ${codes.join(', ') || 'unknown'}. HTTP status: ${diagnostic.httpStatuses.join(', ') || 'unknown'}. ${explanation}${report}`);
}

export function run(args: string[], options: { cwd?: string; capture?: boolean; env?: NodeJS.ProcessEnv } = {}): string {
  let command = process.platform === 'win32' && args[0] === 'npm' ? ['npm.cmd', ...args.slice(1)] : args;
  // Git Bash puts GNU tar first on PATH; it treats D:\ paths as remote hosts.
  if (process.platform === 'win32' && args[0] === 'tar') {
    command = [resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ...args.slice(1)];
  }
  const result = Bun.spawnSync(command, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    stdout: options.capture ? 'pipe' : 'inherit',
    stderr: options.capture ? 'pipe' : 'inherit',
  });
  if (result.exitCode !== 0) {
    if (options.capture && (args[0] === 'npm' || args[0] === 'npm.cmd')) {
      throw npmFailure(args, result.exitCode, result.stdout ?? new Uint8Array(), result.stderr ?? new Uint8Array());
    }
    // Do not include captured output: registry/CLI errors can contain credentials.
    throw new Error(`${args[0]} ${args[1] ?? ''} failed (exit ${result.exitCode}).${options.capture ? ' Check authentication, permissions, and connectivity.' : ''}`);
  }
  return options.capture ? result.stdout?.toString().trim() ?? '' : '';
}

export function integrity(data: Uint8Array): string {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`;
}

export async function registryMetadata(name: string, requestedVersion?: string): Promise<Record<string, unknown> | undefined> {
  const url = `${registry}/${encodeURIComponent(name)}${requestedVersion ? `/${encodeURIComponent(requestedVersion)}` : ''}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Registry lookup for ${name} failed: HTTP ${response.status}. No publish attempted by this lookup.`);
  return await response.json() as Record<string, unknown>;
}

if (import.meta.main) {
  try { console.log(releaseTag()); } catch (error) { console.error((error as Error).message); process.exit(1); }
}
