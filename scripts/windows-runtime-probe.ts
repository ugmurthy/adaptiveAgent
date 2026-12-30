import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const child = Bun.spawn([resolve('dist/probe/agent-runtime.exe')], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
const timer = setTimeout(() => child.kill(), 30_000);
const send = (id: string, method: string, params: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
try {
  send('init', 'initialize', { protocolVersion: '1.10', clientInfo: { name: 'windows-runtime-diagnostic' } });
  for await (const line of createInterface({ input: Readable.fromWeb(child.stdout as never) })) {
    console.log('runtime-rpc-probe', line);
    const message = JSON.parse(line);
    if (message.error) throw new Error(message.error.message);
    if (message.id === 'init') send('version', 'cli/execute', { argv: ['--version', '--output', 'json'], timeoutMs: 20_000 });
    if (message.id === 'version') child.stdin.end();
  }
  console.log('runtime-probe-exit', await child.exited);
} finally {
  clearTimeout(timer);
  child.kill();
  await child.exited;
}
