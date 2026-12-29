import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { Pool, types } from 'pg';

import { UnsupportedTraceRuntimeError, type TraceRuntimeTarget } from './db.js';
import { SQLITE_TRACE_DATABASE_OPTIONS, validateSqliteTraceDatabase } from './trace-session/reader.js';

export interface MemoryEvidenceRecord {
  key: string;
  record: Record<string, unknown>;
}

export interface MemoryEvidence {
  runs: MemoryEvidenceRecord[];
  snapshots: MemoryEvidenceRecord[];
  tools: MemoryEvidenceRecord[];
  events: MemoryEvidenceRecord[];
  orchestrations: MemoryEvidenceRecord[];
  stages: MemoryEvidenceRecord[];
  continuations: MemoryEvidenceRecord[];
  revision: string;
}

type Row = Record<string, unknown>;
type Collection = Exclude<keyof MemoryEvidence, 'revision'>;
interface Selection { collection: Collection; table: string; sql: string }

// Hard aggregate ceilings, checked inside the snapshot before materializing rows.
const MAX_ROWS = 50_000;
const MAX_BYTES = 32 * 1024 * 1024;
const COLLECTIONS: Collection[] = ['runs', 'snapshots', 'tools', 'events', 'orchestrations', 'stages', 'continuations'];
const TABLES = ['agent_runs', 'run_snapshots', 'tool_executions', 'agent_events', 'orchestration_executions', 'orchestration_stages', 'run_continuations'];
const FINGERPRINT = /^[a-f0-9]{64}$/i;

/** Read durable memory evidence only. This never starts or mutates a runtime. */
export async function readMemoryEvidence(target: TraceRuntimeTarget): Promise<MemoryEvidence> {
  if (target.kind === 'memory') throw new UnsupportedTraceRuntimeError('memory');
  if (target.kind === 'sqlite') return readSqlite(target.path);

  const pool = new Pool({
    connectionString: target.config.connectionString,
    ssl: target.config.ssl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    query_timeout: 30_000,
    // Do not depend on global timestamp parsers installed by other trace APIs.
    types: { getTypeParser: (oid, format) => [1082, 1114, 1184].includes(oid) ? (value: string) => value : types.getTypeParser(oid, format) },
  });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const tables = new Set<string>();
      for (const table of TABLES) {
        const result = await client.query('select to_regclass($1) is not null as present', [table]);
        if (result.rows[0].present) tables.add(table);
      }
      validateTables(tables);
      const selections = selectTables('postgres', tables);
      const budget = new Budget();
      for (const selection of selections) {
        const result = await client.query(`select count(*)::text as rows, coalesce(sum(octet_length(row_to_json(e)::text)),0)::text as bytes from (${selection.sql}) e`);
        budget.add(result.rows[0]);
      }
      const evidence = emptyEvidence();
      for (const selection of selections) {
        const result = await client.query(selection.sql);
        evidence[selection.collection] = result.rows.map(row => normalize(selection, row, 'postgres'));
      }
      return finish(evidence);
    } finally {
      try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
  } finally { await pool.end(); }
}

function readSqlite(path: string): MemoryEvidence {
  if (!existsSync(path)) throw new Error(`SQLite runtime database does not exist: ${path}`);
  const { Database } = require('bun:sqlite') as typeof import('bun:sqlite');
  const db: Database = new Database(path, SQLITE_TRACE_DATABASE_OPTIONS);
  try {
    db.exec('PRAGMA query_only=ON');
    db.exec('BEGIN');
    validateSqliteTraceDatabase(db, path);
    const tables = new Set(TABLES.filter(table => db.query("select name from sqlite_master where type='table' and name=?").get(table)));
    validateTables(tables);
    const selections = selectTables('sqlite', tables);
    const budget = new Budget();
    for (const selection of selections) {
      // Bound every column, including identities, before fetching any bodies.
      const columns = db.query(`pragma table_info(${selection.table})`).all() as Array<{ name: string }>;
      const bytes = columns.map(({ name }) => `coalesce(length(cast("${name.replaceAll('"', '""')}" as blob)),0) + 32`).join(' + ');
      budget.add(db.query(`select count(*) as rows, coalesce(sum(${bytes}),0) as bytes from (${selection.sql})`).get() as Row);
    }
    const evidence = emptyEvidence();
    for (const selection of selections) {
      evidence[selection.collection] = (db.query(selection.sql).all() as Row[]).map(row => normalize(selection, row, 'sqlite'));
    }
    return finish(evidence);
  } finally {
    try { if (db.inTransaction) db.exec('ROLLBACK'); } finally { db.close(); }
  }
}

function selectTables(backend: 'sqlite' | 'postgres', tables: Set<string>): Selection[] {
  const fingerprint = backend === 'sqlite' ? "json_extract(r.record_json,'$.metadata.agentConfigurationFingerprint')" : "r.metadata->>'agentConfigurationFingerprint'";
  const eligible = backend === 'sqlite'
    ? `json_type(r.record_json,'$.metadata.agentConfigurationFingerprint')='text' and length(${fingerprint})=64 and ${fingerprint} not glob '*[^a-fA-F0-9]*'`
    : `jsonb_typeof(r.metadata->'agentConfigurationFingerprint')='string' and ${fingerprint} ~ '^[a-fA-F0-9]{64}$'`;
  return TABLES.flatMap((table, index): Selection[] => {
    if (!tables.has(table)) return [];
    const filter = ['run_snapshots', 'tool_executions', 'agent_events'].includes(table)
      ? ` where exists (select 1 from agent_runs r where r.id=e.run_id and ${eligible})` : '';
    // Explicit text projections preserve large identities even when a host
    // has replaced pg's global bigint parser with a lossy number parser.
    const columns = table === 'agent_runs' && backend === 'postgres'
      ? 'e.*, e.result is null as result_is_sql_null'
      : table === 'agent_events'
      ? 'e.*, cast(e.id as text) as exact_id, cast(e.seq as text) as exact_seq'
      : table === 'run_snapshots'
        ? 'e.*, cast(e.snapshot_seq as text) as exact_seq' : 'e.*';
    return [{ collection: COLLECTIONS[index]!, table, sql: `select ${columns} from ${table} e${filter}` }];
  });
}

function validateTables(tables: Set<string>): void {
  for (const table of TABLES.slice(0, 4)) {
    if (!tables.has(table)) throw new Error(`Unsupported memory evidence schema: required table ${table} is missing.`);
  }
  if (tables.has('orchestration_executions') !== tables.has('orchestration_stages')) {
    throw new Error('Unsupported memory evidence schema: orchestration_executions and orchestration_stages must both exist or both be absent.');
  }
  // Older durable databases may predate continuations; absence means no edges.
}

class Budget {
  private rows = 0;
  private bytes = 0;
  add(row: Row): void {
    this.rows += Number(row.rows);
    this.bytes += Number(row.bytes);
    if (!Number.isSafeInteger(this.rows) || !Number.isSafeInteger(this.bytes) || this.rows > MAX_ROWS || this.bytes > MAX_BYTES) {
      throw new Error(`Memory evidence safety limit exceeded (maximum ${MAX_ROWS} rows and ${MAX_BYTES} serialized bytes); no evidence was returned.`);
    }
  }
}

function normalize(selection: Selection, row: Row, backend: 'sqlite' | 'postgres'): MemoryEvidenceRecord {
  const canonical = backend === 'sqlite' && selection.table !== 'agent_events'
    || ['orchestration_executions', 'orchestration_stages'].includes(selection.table);
  let record = canonical ? objectJson(row.record_json, selection.table) : camelRow(row);
  if (!canonical) { delete record.exactId; delete record.exactSeq; }
  switch (selection.collection) {
    case 'runs': {
      record = { ...record, id: row.id, rootRunId: row.root_run_id, parentRunId: row.parent_run_id };
      // SQL NULL means no persisted result; jsonb 'null' is a recorded null result.
      if (backend === 'postgres') {
        if (row.result_is_sql_null) delete record.result;
        delete record.resultIsSqlNull;
      }
      if (!FINGERPRINT.test(string(object(record.metadata).agentConfigurationFingerprint))) record = graphRun(record);
      return { key: string(row.id), record };
    }
    case 'snapshots':
      return { key: string(row.id), record: { ...record, id: row.id, runId: row.run_id, snapshotSeq: row.exact_seq ?? row.snapshot_seq } };
    case 'tools':
      return { key: string(row.idempotency_key), record: { ...record, idempotencyKey: row.idempotency_key, runId: row.run_id } };
    case 'events': {
      delete record.eventType;
      delete record.payloadJson;
      return { key: string(row.exact_id), record: { ...record, id: row.exact_id, runId: row.run_id, seq: row.exact_seq, type: row.event_type, payload: backend === 'sqlite' ? objectJson(row.payload_json, selection.table) : row.payload } };
    }
    case 'orchestrations': return { key: string(row.id), record };
    case 'stages': return { key: JSON.stringify([row.execution_id, row.node_id]), record };
    case 'continuations': {
      // Continuations are graph evidence, never recovery reasons or instructions.
      record = { id: row.id, sourceRunId: row.source_run_id, continuationRunId: row.continuation_run_id };
      return { key: string(row.id), record };
    }
  }
}

function graphRun(record: Row): Row {
  const metadata = object(record.metadata), context = object(record.context);
  const graph: Row = { id: record.id, rootRunId: record.rootRunId, parentRunId: record.parentRunId };
  const safeMetadata = pickStrings(metadata, ['role', 'command', 'orchestrationExecutionId', 'continuedFromRunId', 'recoveredFromRunId', 'continuationOfRunId']);
  for (const field of ['taskPreparation', 'agentSelection', 'orchestration']) {
    const nested = pickStrings(object(metadata[field]), field === 'orchestration' ? ['executionId', 'stage', 'role'] : ['role']);
    if (Object.keys(nested).length) safeMetadata[field] = nested;
  }
  if (Object.keys(safeMetadata).length) graph.metadata = safeMetadata;
  const safeContext: Row = {};
  for (const field of ['continuation', 'orchestration']) {
    const nested = pickStrings(object(context[field]), field === 'continuation' ? ['sourceRunId'] : ['executionId', 'stage', 'role']);
    if (Object.keys(nested).length) safeContext[field] = nested;
  }
  if (Object.keys(safeContext).length) graph.context = safeContext;
  return graph;
}

function pickStrings(record: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter(key => typeof record[key] === 'string').map(key => [key, record[key]]));
}

function camelRow(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), value instanceof Date ? value.toISOString() : value]));
}

function object(value: unknown): Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function objectJson(value: unknown, table: string): Row {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
    return parsed as Row;
  } catch { throw new Error(`Invalid memory evidence JSON object in ${table}.`); }
}

function string(value: unknown): string { return typeof value === 'string' ? value : String(value ?? ''); }

function emptyEvidence(): MemoryEvidence {
  return { runs: [], snapshots: [], tools: [], events: [], orchestrations: [], stages: [], continuations: [], revision: '' };
}

function finish(evidence: MemoryEvidence): MemoryEvidence {
  const hash = createHash('sha256');
  for (const collection of COLLECTIONS) {
    evidence[collection].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    hash.update(JSON.stringify(collection));
    for (const row of evidence[collection]) hash.update(canonicalJson(row));
  }
  evidence.revision = hash.digest('hex');
  return evidence;
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 128) throw new Error('Memory evidence safety limit exceeded: JSON nesting exceeds 128 levels.');
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Row)[key], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
