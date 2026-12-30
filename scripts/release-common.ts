import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const root = resolve(import.meta.dir, '..');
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
  for (const supplied of [process.env.ADAPTIVE_AGENT_RELEASE_TAG, process.env.GITHUB_REF_NAME]) {
    if (supplied && supplied !== expected) throw new Error(`Release tag ${supplied} does not match CLI manifest ${expected}. Use bun run release to prepare a release.`);
  }
  return expected;
}

export function run(args: string[], options: { cwd?: string; capture?: boolean; env?: NodeJS.ProcessEnv } = {}): string {
  const command = process.platform === 'win32' && args[0] === 'npm' ? ['npm.cmd', ...args.slice(1)] : args;
  const result = Bun.spawnSync(command, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    stdout: options.capture ? 'pipe' : 'inherit',
    stderr: options.capture ? 'pipe' : 'inherit',
  });
  if (result.exitCode !== 0) {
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
