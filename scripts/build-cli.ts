import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { root, run, releaseTag } from './release-common.js';

const args = process.argv.slice(2);
const compile = args.length > 0;
if (compile && (![2, 3].includes(args.length) || !/^bun-(darwin-arm64|linux-arm64|linux-x64|windows-x64)$/.test(args[0]!))) {
  throw new Error('Usage: bun scripts/build-cli.ts [bun-<target> <output-directory> [bundled-assets-module]]');
}
if (compile) releaseTag();
else {
  run(['bun', 'run', '--cwd', 'packages/gateway-protocol', 'build']);
  run(['bun', 'run', '--cwd', 'packages/gateway-client', 'build']);
}

const commit = run(['git', 'rev-parse', '--short=12', 'HEAD'], { capture: true });
const dirty = run(['git', 'status', '--porcelain', '--untracked-files=no'], { capture: true }).length > 0;
const target = compile ? args[0]!.slice(4) : `${process.platform}-${process.arch}`;
const define = {
  'process.env.ADAPTIVE_AGENT_BUILD_COMMIT': JSON.stringify(commit + (!compile && dirty ? '.dirty' : '')),
  'process.env.ADAPTIVE_AGENT_BUILD_TARGET': JSON.stringify(target),
  'process.env.ADAPTIVE_AGENT_BUILD_TIMESTAMP': JSON.stringify(new Date().toISOString()),
};

if (compile) {
  const outdir = resolve(args[1]!);
  mkdirSync(outdir, { recursive: true });
  for (const [entry, command] of [
    ['packages/cli/src/adaptive-agent.ts', 'adaptive-agent'],
    ['packages/trace-session/src/trace-session.ts', 'trace-session'],
    ['packages/desktop-bridge/src/main.ts', 'agent-runtime'],
  ]) {
    const result = await Bun.build({
      entrypoints: [resolve(root, entry!)],
      target: 'bun',
      define,
      compile: { target: args[0] as Bun.Build.CompileTarget, outfile: resolve(outdir, command! + (target.startsWith('windows') ? '.exe' : '')) },
      plugins: args[2] ? [{
        name: 'bundled-install-assets',
        setup(build) {
          build.onLoad({ filter: /bundled-assets\.generated\.[jt]s$/ }, () => ({ contents: readFileSync(resolve(args[2]!), 'utf8'), loader: 'ts' }));
        },
      }] : [],
    });
    if (!result.success) throw new AggregateError(result.logs, `Failed to compile ${command} for ${target}`);
    console.log(`Compiled ${command} for ${target}`);
  }
} else {
  run(['bun', 'build', ...['cli-api', 'cli-command-metadata', 'agent-create', 'adaptive-agent', 'evaluate-gaia-jsonl'].map((name) => `packages/cli/src/${name}.ts`), '--outdir', resolve(root, 'packages/cli/dist'), '--target', 'bun', ...Object.entries(define).flatMap(([key, value]) => ['--define', `${key}=${value}`])]);
}
