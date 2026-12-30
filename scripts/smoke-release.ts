import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { releaseTag, root, run, version } from './release-common.js';

const tag = releaseTag();
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const target = `${platform}-${process.arch}`;
if (!['darwin-arm64', 'linux-arm64', 'linux-x64', 'windows-x64'].includes(target)) throw new Error(`Unsupported release smoke target: ${target}`);
const scratch = resolve(root, '.amp/in/orb-backup');
mkdirSync(scratch, { recursive: true });
const temp = mkdtempSync(resolve(scratch, 'release-smoke-'));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: resolve(temp, 'home'), ADAPTIVE_AGENT_HOME: resolve(temp, 'home/.adaptiveAgent') };
for (const key of ['ADAPTIVE_AGENT_VERSION', 'ADAPTIVE_AGENT_COMMIT', 'ADAPTIVE_AGENT_TARGET', 'ADAPTIVE_AGENT_BUILD_TIMESTAMP']) delete env[key];
mkdirSync(env.ADAPTIVE_AGENT_HOME!, { recursive: true });

function checkVersion(command: string[]): void {
  const output = run([...command, '--version', '--output', 'json'], { capture: true, env });
  if (!output) throw new Error(`${command.join(' ')} returned no version output.`);
  const info = JSON.parse(output);
  if (info.version !== version) throw new Error(`Expected CLI ${version}, found ${info.version}.`);
}

function checkHelp(command: string[]): void {
  if (!run([...command, '--help'], { capture: true, env })) throw new Error(`${command.join(' ')} returned no help output.`);
}

async function checkRuntime(binary: string): Promise<void> {
  const child = Bun.spawn([binary], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env });
  const timer = setTimeout(() => child.kill(), 60_000);
  const send = (id: string, method: string, params: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  let completed = false;
  const output: string[] = [];
  try {
    send('init', 'initialize', { protocolVersion: '1.10', clientInfo: { name: 'release-smoke' } });
    for await (const line of createInterface({ input: Readable.fromWeb(child.stdout as never) })) {
      console.log('runtime-probe', line);
      const message = JSON.parse(line);
      if (message.error) throw new Error(`Runtime smoke failed: ${message.error.message}`);
      if (message.id === 'init') send('version', 'cli/execute', { argv: ['--version', '--output', 'json'], timeoutMs: 30_000 });
      if (message.method === 'cli/output' && message.params.stream === 'stdout') output.push(message.params.line);
      if (message.id === 'version') {
        if (message.result.exitCode !== 0 || JSON.parse(output.join('\n')).version !== version) throw new Error('Runtime child CLI returned the wrong version or failed.');
        completed = true;
        child.stdin.end();
      }
    }
    if (await child.exited !== 0 || !completed) throw new Error('Runtime exited before completing the release smoke check.');
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
}

try {
  if (process.argv[2] === '--npm') {
    const bundle = resolve(process.env.ADAPTIVE_AGENT_BUNDLE_DIR ?? resolve(root, 'dist/npm-tarballs'));
    const manifest = JSON.parse(readFileSync(resolve(bundle, 'release-manifest.json'), 'utf8'));
    const suffix = process.platform === 'win32' ? 'win32-x64' : target;
    const dependencies = Object.fromEntries(['@adaptive-agent/cli', `@adaptive-agent/cli-${suffix}`].map((name) => {
      const item = manifest.packages.find((entry: { name: string }) => entry.name === name);
      if (!item) throw new Error(`Missing retained tarball for ${name}.`);
      return [name, `file:${resolve(bundle, item.filename).replaceAll('\\', '/')}`];
    }));
    writeFileSync(resolve(temp, 'package.json'), JSON.stringify({ private: true, dependencies }));
    run(['npm', 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: temp, env });
    const wrapper = resolve(temp, 'node_modules/@adaptive-agent/cli/bin');
    checkVersion(['node', resolve(wrapper, 'adaptive-agent.js')]);
    for (const command of ['adaptive-agent', 'trace-session']) checkHelp(['node', resolve(wrapper, `${command}.js`)]);
  } else if (process.argv.length === 2) {
    const release = resolve(process.env.ADAPTIVE_AGENT_RELEASE_DIR ?? resolve(root, 'dist/release'));
    const extension = process.platform === 'win32' ? 'zip' : 'tar.gz';
    const exe = process.platform === 'win32' ? '.exe' : '';
    run(['tar', '-xf', resolve(release, `adaptive-agent-${tag}-${target}.${extension}`), '-C', temp]);
    checkVersion([resolve(temp, `adaptive-agent${exe}`)]);
    for (const command of ['adaptive-agent', 'trace-session']) checkHelp([resolve(temp, command + exe)]);
    await checkRuntime(resolve(temp, `agent-runtime${exe}`));
    rmSync(resolve(temp, `agent-runtime${exe}`));
    run(['tar', '-xf', resolve(release, `adaptive-agent-runtime-${tag}-${target}.${extension}`), '-C', temp]);
    await checkRuntime(resolve(temp, `agent-runtime${exe}`));
    const workspace = resolve(temp, 'workspace');
    mkdirSync(workspace);
    for (const flags of [['--dry-run', '--yes'], ['--yes']]) run([resolve(temp, `adaptive-agent${exe}`), 'init', ...flags, '--cwd', workspace], { capture: true, env });
  } else throw new Error('Usage: bun scripts/smoke-release.ts [--npm]');
  console.log(`Release smoke passed for ${target} at ${version}${process.argv[2] === '--npm' ? ' (npm)' : ''}.`);
} catch (error) {
  console.error('Smoke failure before cleanup:', error);
  throw error;
} finally { rmSync(temp, { recursive: true, force: true }); }
