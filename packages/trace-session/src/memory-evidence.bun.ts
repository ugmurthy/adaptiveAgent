import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { Pool, types, type PoolClient } from 'pg';

import { readMemoryEvidence, type MemoryEvidence, type TraceRuntimeTarget } from './index.js';

const root = '10000000-0000-0000-0000-000000000001';
const child = '10000000-0000-0000-0000-000000000002';
const excluded = '10000000-0000-0000-0000-000000000003';
const snapshot = '20000000-0000-0000-0000-000000000001';
const execution = '30000000-0000-0000-0000-000000000001';
const continuation = '40000000-0000-0000-0000-000000000001';
const fingerprint = 'aB'.repeat(32);
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => { for (const clean of cleanup.splice(0).reverse()) await clean(); });

function run(id = root): Record<string, unknown> {
  return { id, rootRunId: root, parentRunId: id === root ? null : root, goal: 'retained goal', input: false, context: { zero: 0 }, result: id === root ? false : 0, metadata: { agentConfigurationFingerprint: fingerprint } };
}

function excludedRun(): Record<string, unknown> {
  return { ...run(excluded), goal: 'EXCLUDED-SECRET', result: 'EXCLUDED-SECRET', input: 'EXCLUDED-SECRET',
    metadata: { agentConfigurationFingerprint: 'invalid', role: 'worker', command: 'run', orchestrationExecutionId: execution,
      continuedFromRunId: root, recoveredFromRunId: child, continuationOfRunId: root,
      taskPreparation: { role: 'worker', objective: 'EXCLUDED-SECRET' }, agentSelection: { role: 'worker', instructions: 'EXCLUDED-SECRET' },
      orchestration: { executionId: execution, stage: 'worker', role: 'worker', objective: 'EXCLUDED-SECRET' } },
    context: { secret: 'EXCLUDED-SECRET', continuation: { sourceRunId: root, instructions: 'EXCLUDED-SECRET' },
      orchestration: { executionId: execution, stage: 'worker', role: 'worker', objective: 'EXCLUDED-SECRET' } } };
}

async function sqliteFixture(orchestration = true) {
  const directory = resolve(import.meta.dir, '../../../.amp/in/orb-backup');
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(directory, 'trace-memory-'));
  cleanup.push(() => rm(temporary, { recursive: true, force: true }));
  const path = join(temporary, 'runtime.sqlite');
  const db = new Database(path, { create: true, strict: true });
  db.exec(`
    pragma journal_mode=WAL;
    create table adaptive_agent_migrations(version integer primary key,name text,applied_at text);
    insert into adaptive_agent_migrations values(1,'core:001_runtime_sqlite','2026-01-01');
    create table agent_runs(id text primary key,root_run_id text,parent_run_id text,record_json text);
    create table run_snapshots(id text primary key,run_id text,snapshot_seq integer,record_json text);
    create table tool_executions(idempotency_key text primary key,run_id text,record_json text);
    create table agent_events(id text primary key,run_id text,seq integer,event_type text,payload_json text);
    create table plans(id text);
    create table plan_executions(id text);
    create table run_continuations(id text primary key,source_run_id text,continuation_run_id text,record_json text);
  `);
  for (const record of [run(), run(child), excludedRun()]) {
    db.run('insert into agent_runs values(?,?,?,?)', [String(record.id), root, record.id === root ? null : root, JSON.stringify(record)]);
  }
  db.run('insert into run_snapshots values(?,?,?,?)', [snapshot, root, 0, JSON.stringify({ id: snapshot, runId: root, snapshotSeq: 0, state: { zero: 0, no: false, nil: null } })]);
  db.run('insert into run_snapshots values(?,?,?,?)', ['excluded-snapshot', excluded, 1, JSON.stringify({ state: { secret: 'EXCLUDED-SECRET' } })]);
  db.run('insert into tool_executions values(?,?,?)', ['tool-key', root, JSON.stringify({ runId: root, input: false, output: 0, status: 'completed' })]);
  db.run('insert into tool_executions values(?,?,?)', ['excluded-tool', excluded, JSON.stringify({ output: 'EXCLUDED-SECRET' })]);
  db.run('insert into agent_events values(?,?,?,?,?)', ['9007199254740993', root, '9007199254740995', 'tool.completed', JSON.stringify({ zero: 0, no: false, nil: null })]);
  db.run('insert into agent_events values(?,?,?,?,?)', ['excluded-event', excluded, 1, 'run.completed', JSON.stringify({ result: 'EXCLUDED-SECRET' })]);
  db.run('insert into run_continuations values(?,?,?,?)', [continuation, child, excluded, JSON.stringify({ id: continuation, sourceRunId: child, continuationRunId: excluded, reason: 'EXCLUDED-SECRET' })]);
  if (orchestration) {
    db.exec('create table orchestration_executions(id text primary key,record_json text); create table orchestration_stages(execution_id text,node_id text,record_json text);');
    db.run('insert into orchestration_executions values(?,?)', [execution, JSON.stringify({ id: execution, request: { objective: 'retained orchestration' }, plan: { nodes: [] } })]);
    db.run('insert into orchestration_stages values(?,?,?)', [execution, 'node:1', JSON.stringify({ executionId: execution, nodeId: 'node:1', runId: child, status: 'succeeded' })]);
  }
  cleanup.push(async () => db.close());
  const target: TraceRuntimeTarget = { kind: 'sqlite', path, diagnostic: 'test' };
  return { db, path, target };
}

function assertEvidence(evidence: MemoryEvidence) {
  expect(evidence.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(evidence.runs.find(row => row.key === root)?.record.result).toBe(false);
  expect(evidence.runs.find(row => row.key === child)?.record.result).toBe(0);
  expect(evidence.runs.find(row => row.key === excluded)?.record).toEqual({ id: excluded, rootRunId: root, parentRunId: root,
    metadata: { role: 'worker', command: 'run', orchestrationExecutionId: execution, continuedFromRunId: root, recoveredFromRunId: child, continuationOfRunId: root,
      taskPreparation: { role: 'worker' }, agentSelection: { role: 'worker' }, orchestration: { executionId: execution, stage: 'worker', role: 'worker' } },
    context: { continuation: { sourceRunId: root }, orchestration: { executionId: execution, stage: 'worker', role: 'worker' } } });
  expect(evidence.snapshots).toHaveLength(1);
  expect(evidence.snapshots[0]).toMatchObject({ key: snapshot, record: { id: snapshot, runId: root, snapshotSeq: '0', state: { zero: 0, no: false, nil: null } } });
  expect(evidence.tools).toHaveLength(1);
  expect(evidence.tools[0]).toMatchObject({ key: 'tool-key', record: { input: false, output: 0, status: 'completed' } });
  expect(evidence.events).toHaveLength(1);
  expect(evidence.events[0]).toMatchObject({ key: '9007199254740993', record: { id: '9007199254740993', seq: '9007199254740995', type: 'tool.completed', payload: { zero: 0, no: false, nil: null } } });
  expect(evidence.orchestrations[0]).toMatchObject({ key: execution, record: { id: execution, request: { objective: 'retained orchestration' }, plan: { nodes: [] } } });
  expect(evidence.stages[0]).toMatchObject({ key: JSON.stringify([execution, 'node:1']), record: { executionId: execution, nodeId: 'node:1', runId: child } });
  expect(evidence.continuations).toEqual([{ key: continuation, record: { id: continuation, sourceRunId: child, continuationRunId: excluded } }]);
  expect(JSON.stringify(evidence)).not.toContain('EXCLUDED-SECRET');
}

describe('readMemoryEvidence SQLite public API', () => {
  it('normalizes exact identities and false/zero/null, retaining excluded runs only as graph evidence', async () => {
    const { target } = await sqliteFixture();
    assertEvidence(await readMemoryEvidence(target));
  });

  it('distinguishes a missing result from explicit null without inventing values', async () => {
    const { db, target } = await sqliteFixture();
    const record = run(); delete record.result;
    db.run('update agent_runs set record_json=? where id=?', [JSON.stringify(record), root]);
    expect(Object.hasOwn((await readMemoryEvidence(target)).runs.find(row => row.key === root)!.record, 'result')).toBe(false);
    record.result = null;
    db.run('update agent_runs set record_json=? where id=?', [JSON.stringify(record), root]);
    expect((await readMemoryEvidence(target)).runs.find(row => row.key === root)!.record.result).toBe(null);
  });

  it('does not create missing databases and rejects unsupported/newer schemas and nondurable runtimes', async () => {
    const { path, db } = await sqliteFixture();
    const missing = `${path}.missing`;
    await expect(readMemoryEvidence({ kind: 'sqlite', path: missing, diagnostic: 'test' })).rejects.toThrow(/does not exist/);
    expect(existsSync(missing)).toBe(false);
    await expect(readMemoryEvidence({ kind: 'memory', diagnostic: 'test' })).rejects.toThrow(/no durable data/);
    db.run("insert into adaptive_agent_migrations values(99,'future','2026')");
    await expect(readMemoryEvidence({ kind: 'sqlite', path, diagnostic: 'test' })).rejects.toThrow(/newer SQLite runtime schema/);
    db.exec('drop table adaptive_agent_migrations');
    await expect(readMemoryEvidence({ kind: 'sqlite', path, diagnostic: 'test' })).rejects.toThrow(/adaptive_agent_migrations is missing/);
  });

  it('supports absent orchestration/continuation tables and fails clearly on partial orchestration schema', async () => {
    const { db, target } = await sqliteFixture(false);
    db.exec('drop table run_continuations');
    const evidence = await readMemoryEvidence(target);
    expect(evidence.orchestrations).toEqual([]); expect(evidence.stages).toEqual([]); expect(evidence.continuations).toEqual([]);
    db.exec('create table orchestration_executions(id text,record_json text)');
    await expect(readMemoryEvidence(target)).rejects.toThrow(/must both exist or both be absent/);
  });

  it('hashes canonical collection content and membership, independent of database/JSON row order', async () => {
    const { db, target } = await sqliteFixture();
    const initial = await readMemoryEvidence(target);
    const rows = db.query('select * from agent_runs').all() as Array<{ id: string; root_run_id: string; parent_run_id: string | null; record_json: string }>;
    db.exec('delete from agent_runs');
    for (const row of rows.reverse()) {
      const record = Object.fromEntries(Object.entries(JSON.parse(row.record_json)).reverse());
      db.run('insert into agent_runs values(?,?,?,?)', [row.id, row.root_run_id, row.parent_run_id, JSON.stringify(record)]);
    }
    expect((await readMemoryEvidence(target)).revision).toBe(initial.revision);
    db.run('update agent_runs set parent_run_id=null where id=?', [excluded]);
    const relationship = await readMemoryEvidence(target);
    expect(relationship.revision).not.toBe(initial.revision);
    db.run('delete from run_continuations where id=?', [continuation]);
    const noContinuation = await readMemoryEvidence(target);
    expect(noContinuation.revision).not.toBe(relationship.revision);
    db.exec("update agent_events set payload_json='{}' where id='9007199254740993'");
    expect((await readMemoryEvidence(target)).revision).not.toBe(noContinuation.revision);
  });

  it('ignores excluded content changes but includes graph membership and classification changes', async () => {
    const { db, target } = await sqliteFixture();
    const before = await readMemoryEvidence(target);
    const record = excludedRun(); record.goal = 'another excluded goal'; record.result = null;
    db.run('update agent_runs set record_json=? where id=?', [JSON.stringify(record), excluded]);
    expect((await readMemoryEvidence(target)).revision).toBe(before.revision);
    (record.metadata as Record<string, unknown>).role = 'quality';
    db.run('update agent_runs set record_json=? where id=?', [JSON.stringify(record), excluded]);
    const role = await readMemoryEvidence(target);
    expect(role.revision).not.toBe(before.revision);
    db.run('delete from agent_runs where id=?', [excluded]);
    expect((await readMemoryEvidence(target)).revision).not.toBe(role.revision);
  });

  it('filters missing, wrong-type, nonhex, short and long fingerprints', async () => {
    const { db, target } = await sqliteFixture();
    for (const invalid of [undefined, null, 123, {}, 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
      db.run('update agent_runs set record_json=? where id=?', [JSON.stringify({ ...run(), metadata: { agentConfigurationFingerprint: invalid } }), root]);
      const evidence = await readMemoryEvidence(target);
      expect(evidence.runs.find(row => row.key === root)!.record).toEqual({ id: root, rootRunId: root, parentRunId: null });
      expect(evidence.events).toEqual([]); expect(evidence.tools).toEqual([]); expect(evidence.snapshots).toEqual([]);
    }
  });

  it('revises for snapshot, tool, orchestration and stage changes without any root timestamp update', async () => {
    const { db, target } = await sqliteFixture();
    let revision = (await readMemoryEvidence(target)).revision;
    for (const sql of [
      "update run_snapshots set record_json=json_set(record_json,'$.state.zero',1) where snapshot_seq=0",
      "update tool_executions set record_json=json_set(record_json,'$.output',1) where idempotency_key='tool-key'",
      "update orchestration_executions set record_json=json_set(record_json,'$.plan.version',2)",
      `update orchestration_stages set record_json=json_set(record_json,'$.runId','${root}')`,
      'delete from orchestration_stages',
    ]) {
      db.exec(sql);
      const next = (await readMemoryEvidence(target)).revision;
      expect(next).not.toBe(revision); revision = next;
    }
  });

  it('rejects corrupt JSON evidence rather than treating it as absent', async () => {
    const { db, target } = await sqliteFixture();
    db.run("update run_snapshots set record_json='not JSON'");
    await expect(readMemoryEvidence(target)).rejects.toThrow(/Invalid memory evidence JSON object in run_snapshots/);
  });

  it('rejects excessive row counts and bytes before fetching record bodies, without truncation', async () => {
    const { db, target } = await sqliteFixture();
    db.exec("with recursive n(x) as (select 1 union all select x+1 from n where x<50001) insert into run_continuations select 'edge-'||x,'a','b','{}' from n");
    await expect(readMemoryEvidence(target)).rejects.toThrow(/safety limit exceeded/);
    db.exec("delete from run_continuations; update agent_runs set record_json=json_object('large',hex(zeroblob(17000000))) where id='10000000-0000-0000-0000-000000000001'");
    await expect(readMemoryEvidence(target)).rejects.toThrow(/safety limit exceeded/);
  });

  it('uses one read-only consistent snapshot even when a WAL writer commits between queries', async () => {
    const { db, target } = await sqliteFixture();
    const original = Database.prototype.query;
    let checked = false;
    const spy = spyOn(Database.prototype, 'query').mockImplementation((function (this: Database, sql: string) {
      if (!checked && sql.startsWith('select count(*)')) {
        checked = true;
        expect(original.call(this, 'pragma query_only').get()).toEqual({ query_only: 1 });
        expect(() => this.run("update agent_runs set record_json='{}'")).toThrow(/readonly|read-only/i);
        // File-level read-only remains enforced even if query_only is disabled.
        this.exec('PRAGMA query_only=OFF');
        expect(() => this.run("update agent_runs set record_json='{}'")).toThrow(/readonly|read-only/i);
        this.exec('PRAGMA query_only=ON');
        db.run("update agent_events set payload_json='{}' where id='9007199254740993'");
      }
      return original.call(this, sql);
    }) as typeof original);
    let evidence: MemoryEvidence;
    try { evidence = await readMemoryEvidence(target); } finally { spy.mockRestore(); }
    expect(checked).toBe(true);
    expect(evidence.events[0]!.record.payload).toEqual({ zero: 0, no: false, nil: null });
    expect((await readMemoryEvidence(target)).events[0]!.record.payload).toEqual({});
  });
});

// Explicit opt-in: the test writes only to a random, disposable schema on a
// loopback Postgres server, and drops that schema even after a failed assertion.
const pgUrl = process.env.TRACE_MEMORY_TEST_DATABASE_URL;
const localPg = pgUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(pgUrl).hostname);

async function postgresFixture() {
  if (!pgUrl || !localPg) throw new Error('Postgres evidence tests require a loopback TRACE_MEMORY_TEST_DATABASE_URL.');
  const pool = new Pool({ connectionString: pgUrl });
  const writer = await pool.connect();
  const schema = `trace_memory_${randomUUID().replaceAll('-', '')}`;
  cleanup.push(async () => { try { await writer.query(`drop schema if exists ${schema} cascade`); } finally { writer.release(); await pool.end(); } });
  await writer.query(`create schema ${schema}; set search_path to ${schema}`);
  const connection = new URL(pgUrl); connection.searchParams.set('options', `-c search_path=${schema}`);
  const target: TraceRuntimeTarget = { kind: 'postgres', diagnostic: 'test', config: { connectionString: connection.toString() } };
  await writer.query(`
    create table agent_runs(id uuid primary key,root_run_id uuid,parent_run_id uuid,goal text,input jsonb,context jsonb,result jsonb,metadata jsonb,execution_context jsonb,created_at timestamptz default now());
    create table run_snapshots(id uuid,run_id uuid,snapshot_seq bigint,state jsonb);
    create table tool_executions(idempotency_key text,run_id uuid,input jsonb,output jsonb,status text,child_run_id uuid);
    create table agent_events(id bigint,run_id uuid,seq bigint,event_type text,payload jsonb);
    create table orchestration_executions(id uuid,record_json jsonb);
    create table orchestration_stages(execution_id uuid,node_id text,record_json jsonb);
    create table run_continuations(id uuid,source_run_id uuid,continuation_run_id uuid,reason text);
  `);
  for (const record of [run(), run(child), excludedRun()]) {
    await writer.query('insert into agent_runs(id,root_run_id,parent_run_id,goal,input,context,result,metadata) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [record.id, root, record.id === root ? null : root, record.goal, JSON.stringify(record.input), record.context, JSON.stringify(record.result), record.metadata]);
  }
  await writer.query('insert into run_snapshots values($1,$2,0,$3),($4,$5,1,$6)', [snapshot, root, { zero: 0, no: false, nil: null }, randomUUID(), excluded, { secret: 'EXCLUDED-SECRET' }]);
  await writer.query("insert into tool_executions values('tool-key',$1,'false','0','completed',null),('excluded-tool',$2,'null',$3,'completed',null)", [root, excluded, JSON.stringify('EXCLUDED-SECRET')]);
  await writer.query("insert into agent_events values(9007199254740993,$1,9007199254740995,'tool.completed',$2),(1,$3,1,'run.completed',$4)", [root, { zero: 0, no: false, nil: null }, excluded, { result: 'EXCLUDED-SECRET' }]);
  await writer.query('insert into orchestration_executions values($1,$2)', [execution, { id: execution, request: { objective: 'retained orchestration' }, plan: { nodes: [] } }]);
  await writer.query('insert into orchestration_stages values($1,$2,$3)', [execution, 'node:1', { executionId: execution, nodeId: 'node:1', runId: child }]);
  await writer.query('insert into run_continuations values($1,$2,$3,$4)', [continuation, child, excluded, 'EXCLUDED-SECRET']);
  return { writer, target };
}

describe('readMemoryEvidence Postgres public API', () => {
  it.skipIf(!localPg)('matches SQLite evidence semantics and distinguishes SQL NULL from a recorded JSON null', async () => {
    const { writer, target } = await postgresFixture();
    assertEvidence(await readMemoryEvidence(target));
    await writer.query('update agent_runs set result=null where id=$1', [root]);
    const evidence = await readMemoryEvidence(target);
    expect(evidence.runs.find(row => row.key === root)!.record).not.toHaveProperty('result');
    await writer.query("update agent_runs set result='null'::jsonb where id=$1", [root]);
    expect((await readMemoryEvidence(target)).runs.find(row => row.key === root)!.record.result).toBe(null);
    expect(evidence.runs.find(row => row.key === root)!.record.executionContext).toBe(null);
    expect(evidence.runs.find(row => row.key === root)!.record).not.toHaveProperty('root_run_id');
    const before = evidence.revision;
    await writer.query('delete from run_continuations');
    expect((await readMemoryEvidence(target)).revision).not.toBe(before);
  });

  it.skipIf(!localPg)('supports absent optional tables and rejects a partial schema without leaking connections', async () => {
    const { writer, target } = await postgresFixture();
    await writer.query('drop table orchestration_stages');
    await expect(readMemoryEvidence(target)).rejects.toThrow(/must both exist or both be absent/);
    await writer.query('drop table orchestration_executions; drop table run_continuations');
    const evidence = await readMemoryEvidence(target);
    expect(evidence.orchestrations).toEqual([]); expect(evidence.stages).toEqual([]); expect(evidence.continuations).toEqual([]);
  });

  it.skipIf(!localPg)('is independent of global timestamp and bigint parser changes', async () => {
    const { target } = await postgresFixture();
    const before = await readMemoryEvidence(target);
    const bigintParser = types.getTypeParser(20, 'text'), timestampParser = types.getTypeParser(1184, 'text');
    try {
      types.setTypeParser(20, Number);
      types.setTypeParser(1184, value => `host parser: ${value}`);
      const evidence = await readMemoryEvidence(target);
      expect(evidence.revision).toBe(before.revision);
      expect(evidence.events[0]!.record.seq).toBe('9007199254740995');
      expect(evidence.events[0]!.record).not.toHaveProperty('exactId');
      expect(evidence.snapshots[0]!.record).not.toHaveProperty('exactSeq');
    } finally {
      types.setTypeParser(20, bigintParser); types.setTypeParser(1184, timestampParser);
    }
  });

  it.skipIf(!localPg)('fails bounded preflights for excessive rows and bytes before returning any evidence', async () => {
    const { writer, target } = await postgresFixture();
    await writer.query("insert into run_continuations select gen_random_uuid(),$1,$2,'bounded' from generate_series(1,50001)", [root, child]);
    await expect(readMemoryEvidence(target)).rejects.toThrow(/safety limit exceeded/);
    await writer.query("delete from run_continuations; update agent_runs set goal=repeat('x',33554433)");
    await expect(readMemoryEvidence(target)).rejects.toThrow(/safety limit exceeded/);
  });

  it.skipIf(!localPg)('checks out one repeatable-read read-only transaction and rolls back/releases it after a concurrent write', async () => {
    const { writer, target } = await postgresFixture();
    const connect = Pool.prototype.connect as (this: Pool) => Promise<PoolClient>;
    let checked = false, connections = 0, released = 0;
    const statements: string[] = [];
    const spy = spyOn(Pool.prototype, 'connect').mockImplementation(async function (this: Pool) {
      connections++;
      const client = await connect.call(this);
      const query = client.query.bind(client) as (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
      const release = client.release.bind(client);
      client.release = (...args) => { released++; return release(...args); };
      client.query = (async (sql: string, values?: unknown[]) => {
        statements.push(sql);
        const result = await query(sql, values);
        if (!checked && sql.startsWith('select count(*)')) {
          checked = true;
          expect((await query('show transaction_read_only')).rows[0]!.transaction_read_only).toBe('on');
          expect((await query('show transaction_isolation')).rows[0]!.transaction_isolation).toBe('repeatable read');
          await query('savepoint readonly_check');
          await expect(query("update agent_runs set goal='should not write'")).rejects.toThrow(/read-only transaction/);
          await query('rollback to savepoint readonly_check');
          await writer.query("update agent_events set payload='{}' where id=9007199254740993");
        }
        return result;
      }) as typeof client.query;
      return client;
    });
    let evidence: MemoryEvidence;
    try { evidence = await readMemoryEvidence(target); } finally { spy.mockRestore(); }
    expect(checked).toBe(true); expect(connections).toBe(1); expect(released).toBe(1);
    expect(statements[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(evidence.events[0]!.record.payload).toEqual({ zero: 0, no: false, nil: null });
    expect((await readMemoryEvidence(target)).events[0]!.record.payload).toEqual({});
  });
});
