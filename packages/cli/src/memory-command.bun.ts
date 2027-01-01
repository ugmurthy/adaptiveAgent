import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterEach, expect, test, spyOn } from 'bun:test';
import { runSqliteRuntimeMigrations } from '@adaptive-agent/core';
import { agentConfigurationFingerprint, loadAgentSdkConfig } from '@adaptive-agent/agent-sdk';
import { main, parseCliArgs } from './adaptive-agent.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'memory-cli-')));
  directories.push(cwd);
  const path = join(cwd, 'runtime.sqlite');
  await writeFile(join(cwd, 'agent.settings.json'), JSON.stringify({ runtime: { mode: 'sqlite', sqlitePath: path, autoMigrate: true }, inference: { mode: 'byok' } }));
  // Resolving tools or starting a model would fail. Inspection must need neither.
  await writeFile(join(cwd, 'agent.json'), JSON.stringify({ id: 'researcher', name: 'Researcher', invocationModes: ['run'], defaultInvocationMode: 'run', model: { provider: 'ollama', model: 'not-a-live-model' }, tools: ['missing-handler'], systemInstructions: 'Do not copy system instructions' }));
  const config = await loadAgentSdkConfig({ cwd });
  const fingerprint = agentConfigurationFingerprint(config);
  const db = new Database(path);
  runSqliteRuntimeMigrations(db);
  for (const [id, status, fp, workspace, result] of [
    ['success', 'succeeded', fingerprint, cwd, false],
    ['failure', 'failed', fingerprint, cwd, null],
    ['different', 'succeeded', 'c'.repeat(64), cwd, 'changed-config'],
    ['legacy', 'succeeded', null, cwd, 'legacy-private-output'],
    ['unknown-workspace', 'succeeded', fingerprint, null, 'unknown workspace'],
  ] as const) {
    const record = { id, rootRunId: id, status, goal: 'Inspect timeout report', result, metadata: { agentId: 'researcher', agentConfigurationFingerprint: fp }, executionContext: { fileAccess: { workspaceRoot: workspace } }, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' };
    db.run('insert into agent_runs(id,root_run_id,status,version,created_at,updated_at,record_json) values(?,?,?,0,?,?,?)', [id, id, status, record.createdAt, record.updatedAt, JSON.stringify(record)]);
  }
  db.close();
  return { cwd, path };
}

async function invoke(cwd: string, args: string[], output = 'json') {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const code = await main(['memory', ...args, '--cwd', cwd, '--output', output]);
    return { code, output: String(log.mock.calls.at(-1)?.[0]) };
  } finally { log.mockRestore(); }
}

test('search, show and status read real history without executing handlers, providers, or migrations', async () => {
  const { cwd, path } = await fixture();
  const before = createHash('sha256').update(await readFile(path)).digest('hex');
  const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => { throw new Error('unexpected network call'); }, { preconnect: globalThis.fetch.preconnect }));
  try {
    const search = await invoke(cwd, ['search', 'timeout', '--limit', '1']);
    expect(search.code).toBe(0);
    const found = JSON.parse(search.output);
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0].fingerprintMatch).toBe('recorded fingerprint matches');
    expect(found.hits[0].card.subjectId).toBeOneOf(['failure', 'success']);
    const key = found.hits[0].card.key;
    const show = JSON.parse((await invoke(cwd, ['show', key, '--revision', found.sourceRevision], 'jsonl')).output);
    expect(show.card.key).toBe(key);
    expect(show.changedSinceRevision).toBe(false);
    const status = JSON.parse((await invoke(cwd, ['status'])).output);
    expect(status.coverage).toMatchObject({ eligibleRuns: 4, fingerprintedRuns: 4, fingerprintGroups: 2 });
    expect(status.scopedEligibleSubjects).toBe(2);
    expect(status.complete).toBe(true);
    expect(status.indexMode).toBe('in-memory');
    expect(network).not.toHaveBeenCalled();
    expect(createHash('sha256').update(await readFile(path)).digest('hex')).toBe(before);
    expect(JSON.stringify(found)).not.toContain('legacy-private-output');
    expect(JSON.stringify(show)).not.toContain('Do not copy system instructions');
  } finally { network.mockRestore(); }
});

test('broadening is explicit; unknown workspaces and legacy history never enter default hits', async () => {
  const { cwd } = await fixture();
  const exact = JSON.parse((await invoke(cwd, ['search', 'timeout'])).output);
  expect(exact.hits.map((hit: { card: { subjectId: string } }) => hit.card.subjectId).sort()).toEqual(['failure', 'success']);
  const broad = JSON.parse((await invoke(cwd, ['search', 'timeout', '--all-fingerprints', '--all-workspaces'])).output);
  expect(broad.hits.map((hit: { card: { subjectId: string } }) => hit.card.subjectId).sort()).toEqual(['different', 'failure', 'success', 'unknown-workspace']);
  const empty = await invoke(cwd, ['search', 'unfindable-keyword'], 'pretty');
  expect(empty.code).toBe(0);
  expect(empty.output).toContain('No matches in this scope');
  expect(empty.output).toContain('--all-fingerprints');
});

test('show refreshes changed evidence and works without the historical agent profile', async () => {
  const { cwd, path } = await fixture();
  const found = JSON.parse((await invoke(cwd, ['search', 'timeout'])).output);
  const hit = found.hits.find((entry: { card: { subjectId: string } }) => entry.card.subjectId === 'success');
  await unlink(join(cwd, 'agent.json'));
  const db = new Database(path);
  const row = db.query('select record_json from agent_runs where id=?').get('success') as { record_json: string };
  const record = JSON.parse(row.record_json);
  record.result = { answer: 'updated', password: 'do-not-display', text: '\x1b[31mcontrol' };
  db.run('update agent_runs set record_json=? where id=?', [JSON.stringify(record), 'success']);
  db.close();
  const shown = JSON.parse((await invoke(cwd, ['show', hit.card.key, '--revision', found.sourceRevision])).output);
  expect(shown.changedSinceRevision).toBe(true);
  expect(shown.card.outcome.result.preview).toContain('updated');
  expect(shown.card.outcome.result.preview).not.toContain('do-not-display');
  expect(shown.card.outcome.result.preview).not.toContain('\x1b');
  const status = JSON.parse((await invoke(cwd, ['status'])).output);
  expect(status.scopedEligibleSubjects).toBeNull();
  expect(status.scopeError).toBeString();
  await expect(invoke(cwd, ['search', 'timeout'])).rejects.toThrow('Cannot resolve memory search scope');
  const other = await fixture();
  await expect(invoke(other.cwd, ['show', hit.card.key])).rejects.toThrow('unavailable in the configured source');
});

test('missing durable sources are not created; unsupported scope and execution flags are rejected', async () => {
  const { cwd, path } = await fixture();
  await unlink(path);
  await expect(invoke(cwd, ['status'])).rejects.toThrow();
  expect(await Bun.file(path).exists()).toBe(false);
  for (const args of [[], ['search'], ['show', 'not-a-card'], ['search', 'timeout', '--yes'], ['search', 'timeout', '--all-agents'], ['search', 'timeout', '--limit', '101'], ['status', '--runtime', 'sqlite'], ['search', 'timeout', '--typo']]) {
    expect(() => parseCliArgs(['memory', ...args])).toThrow();
  }
  const help = await invoke(cwd, ['--help'], 'pretty');
  expect(help.output).toContain('No cache, database migrations');
});

test('memory cannot be redirected into spec execution in either flag order', async () => {
  const { cwd, path } = await fixture();
  await unlink(path);
  const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => { throw new Error('unexpected network call'); }, { preconnect: globalThis.fetch.preconnect }));
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const args of [['memory', 'status', '--spec', 'execute.json'], ['--spec', 'execute.json', 'memory', 'status']]) {
      expect(() => parseCliArgs(args)).toThrow('Unsupported memory option: --spec');
      await expect(main([...args, '--cwd', cwd])).rejects.toThrow('Unsupported memory option: --spec');
      expect(await main([...args, '--cwd', cwd, '--help'])).toBe(0);
    }
    expect(parseCliArgs(['--spec', 'execute.json']).command).toBe('spec');
    expect(parseCliArgs(['spec', 'execute.json']).specPath).toBe('execute.json');
    expect(network).not.toHaveBeenCalled();
    expect(await Bun.file(path).exists()).toBe(false);
  } finally { network.mockRestore(); log.mockRestore(); }
});
