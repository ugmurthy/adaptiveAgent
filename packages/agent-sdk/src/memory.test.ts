import { describe, expect, it } from 'vitest';
import { buildMemoryIndex, memoryCardKey, searchMemory, type MemoryEvidence, type MemoryEvidenceRecord } from './memory.js';

const fingerprint = 'a'.repeat(64);
const scope = { workspace: '/project', agentId: 'researcher', fingerprint };
function run(id: string, patch: Record<string, unknown> = {}): MemoryEvidenceRecord {
  return { key: id, record: { id, rootRunId: id, status: 'succeeded', goal: 'Inspect src/retry.ts timeout', result: 'done', createdAt: '2026-12-20T00:00:00Z', metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint }, executionContext: { fileAccess: { workspaceRoot: '/project' } }, ...patch } };
}
function evidence(runs: MemoryEvidenceRecord[]): MemoryEvidence {
  return { runs, snapshots: [], tools: [], events: [], stages: [], orchestrations: [], continuations: [], revision: 'b'.repeat(64) };
}

describe('memory-card public policy', () => {
  it('indexes closed fingerprint-bearing tasks, never internal, child, continuation, legacy or interrupted runs', () => {
    const data = evidence([
      run('success'), run('failed', { status: 'failed', errorCode: 'TOOL_ERROR' }), run('cancelled', { status: 'cancelled' }),
      run('legacy', { metadata: { agentId: 'researcher' }, result: 'legacy content must not escape' }),
      run('bad', { metadata: { agentConfigurationFingerprint: 'not-a-fingerprint' } }),
      run('preparer', { metadata: { agentConfigurationFingerprint: fingerprint, command: 'task-preparation' } }),
      run('child', { rootRunId: 'success', parentRunId: 'success' }), run('continuation'), run('interrupted', { status: 'interrupted' }),
    ]);
    data.continuations.push({ key: 'link', record: { sourceRunId: 'success', continuationRunId: 'continuation' } });
    const index = buildMemoryIndex(data, 'source');
    expect(index.cards.map(card => card.subjectId)).toEqual(['success', 'failed', 'cancelled']);
    expect(index.coverage.exclusions).toEqual({ fingerprint_missing_or_invalid: 2, internal: 1, support: 2, not_closed: 1 });
    expect(index.cards[0].links).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'support', id: 'child' }), expect.objectContaining({ kind: 'continuation', id: 'continuation' })]));
    expect(JSON.stringify(index)).not.toContain('legacy content');
  });

  it('keeps original/prepared/effective intent and error provenance without claiming correctness or cause', () => {
    const data = evidence([run('task', { goal: 'Prepared effective request', metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, taskPreparation: { originalObjective: 'Original request', preparedObjective: 'Prepared request', preparationRunId: 'legacy' } } }), run('legacy', { metadata: {} })]);
    data.tools.push({ key: 'tool', record: { runId: 'task', status: 'completed', toolName: 'shell_exec', output: { error: { code: 'ENOENT', message: 'missing path' }, exitCode: 0 } } });
    const card = buildMemoryIndex(data, 'source').cards[0];
    expect(card.intent.original).toMatchObject({ value: 'Original request', evidence: { recordKind: 'runs', key: 'task', field: 'metadata.taskPreparation.originalObjective' }, truncated: false });
    expect(card.intent.prepared?.value).toBe('Prepared request');
    expect(card.intent.effective?.value).toBe('Prepared effective request');
    expect(card.outcome.status.value).toBe('succeeded');
    expect(card.observations.errors).toMatchObject([{ kind: 'returned-error', code: 'ENOENT', evidence: { key: 'tool', field: 'output.error' } }]);
    expect(card.observations.checks).toMatchObject([{ kind: 'process-exit', exitCode: 0 }]);
    expect(card.warnings).toContain('correctness_unverified');
    expect(card.warnings).toContain('context_out_of_scope');
    expect(card).not.toHaveProperty('rootCause');
    expect(card).not.toHaveProperty('safeToReuse');
  });

  it('separates recorded false, zero, null and missing results', () => {
    const data = evidence([run('false', { result: false }), run('zero', { result: 0 }), run('null', { result: null }), run('missing')]);
    delete data.runs[3].record.result;
    const cards = buildMemoryIndex(data, 'source').cards;
    expect(cards.map(card => [card.outcome.result.presence, card.outcome.result.preview])).toEqual([['recorded', 'false'], ['recorded', '0'], ['recorded', 'null'], ['missing', null]]);
    expect(cards[0].warnings).not.toContain('result_missing_or_empty');
    expect(cards[2].warnings).toContain('result_missing_or_empty');
  });

  it('retains chat request locators while only explicit context establishes dependency', () => {
    const data = evidence([run('chat', { status: 'failed', goal: '' }), run('dependent', { metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, contextRefs: { source: [{ kind: 'run', id: 'chat' }, { kind: 'run', id: 'missing' }] } } })]);
    data.snapshots.push({ key: 'snapshot-2', record: { runId: 'chat', snapshotSeq: 2, state: { messages: [{ role: 'user', content: 'First question' }, { role: 'assistant', content: 'Do not copy this prior answer' }, { role: 'user', content: 'Revise that report' }] } } });
    const [chat, dependent] = buildMemoryIndex(data, 'source').cards;
    expect(chat.intent.original).toMatchObject({ value: 'Revise that report', evidence: { recordKind: 'snapshots', key: 'snapshot-2', field: 'state.messages[2].content' } });
    expect(chat.context).toMatchObject({ dependency: 'unknown', priorUserTurns: 1 });
    expect(JSON.stringify(chat)).not.toContain('Do not copy this prior answer');
    expect(dependent.context.dependency).toBe('required');
    expect(dependent.links).toMatchObject([{ id: 'chat', resolution: 'resolved' }, { id: 'missing', resolution: 'missing' }]);
    expect(dependent.warnings).toContain('reference_missing');
  });

  it('filters before ranking and limit, deduplicates intent weighting, and requires explicit scope broadening', () => {
    const data = evidence([
      run('other-config', { metadata: { agentId: 'researcher', agentConfigurationFingerprint: 'c'.repeat(64) } }),
      run('other-workspace', { executionContext: { fileAccess: { workspaceRoot: '/other' } } }),
      run('unknown-workspace', { executionContext: {} }),
      run('duplicate', { goal: 'timeout', metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, taskPreparation: { originalObjective: 'timeout', preparedObjective: 'timeout' } }, createdAt: '2026-12-23T00:00:00Z' }),
      run('best', { createdAt: '1766188800000' }),
    ]);
    const index = buildMemoryIndex(data, 'source');
    expect(searchMemory(index, 'src/retry.ts timeout', scope, 1).map(hit => hit.card.subjectId)).toEqual(['best']);
    expect(searchMemory(index, 'timeout', scope).map(hit => hit.card.subjectId)).toEqual(['duplicate', 'best']);
    expect(searchMemory(index, 'timeout', { ...scope, allFingerprints: true }).map(hit => hit.card.subjectId)).toContain('other-config');
    expect(searchMemory(index, 'timeout', { ...scope, allWorkspaces: true }).map(hit => hit.card.subjectId)).toEqual(expect.arrayContaining(['other-workspace', 'unknown-workspace']));
    expect(searchMemory(index, 'not-in-intent', scope)).toEqual([]);
    expect(() => searchMemory(index, '', scope)).toThrow(/nonblank/);
    expect(index.cards.find(card => card.subjectId === 'best')?.outcome.createdAt?.value).toBe('2025-12-20T00:00:00.000Z');
    expect(memoryCardKey('other-source', 'run', 'best')).not.toBe(index.cards.find(card => card.subjectId === 'best')?.key);
  });

  it('indexes only the goal in multipart runtime envelopes, while preserving ordinary multipart chat', () => {
    const data = evidence([run('task'), run('blank', { goal: '' }), run('chat', { goal: '' })]);
    for (const id of ['task', 'blank']) {
      data.snapshots.push({ key: `${id}-snapshot`, record: { runId: id, snapshotSeq: 1, state: { messages: [{ role: 'user', content: [
        { type: 'text', text: JSON.stringify({ goal: id === 'blank' ? '' : 'Inspect originalgoal', input: { value: 'inputmarker' }, context: { instructions: 'contextmarker' } }) },
        { type: 'text', text: 'File read fallback: attachmentmarker' },
        { type: 'file', file: { source: { kind: 'path', path: '/project/input.txt' } } },
      ] }] } } });
    }
    data.snapshots.push({ key: 'chat-snapshot', record: { runId: 'chat', snapshotSeq: 1, state: { messages: [{ role: 'user', content: [{ type: 'text', text: 'First chatpart' }, { type: 'text', text: 'Second chatpart' }] }] } } });
    const index = buildMemoryIndex(data, 'source');
    expect(index.cards.map(card => card.subjectId)).toEqual(['task', 'chat']);
    expect(index.cards[0].intent.original).toMatchObject({ value: 'Inspect originalgoal', evidence: { recordKind: 'snapshots', key: 'task-snapshot' } });
    expect(index.cards[0].inputs.descriptors).toMatchObject([{ type: 'file', path: '/project/input.txt' }]);
    expect(searchMemory(index, 'inputmarker contextmarker attachmentmarker', scope)).toEqual([]);
    expect(searchMemory(index, 'originalgoal', scope).map(hit => hit.card.subjectId)).toEqual(['task']);
    expect(searchMemory(index, 'chatpart', scope).map(hit => hit.card.subjectId)).toEqual(['chat']);
    expect(index.cards[1].intent.original?.value).toBe('First chatpart\nSecond chatpart');
  });

  it('reads inference mode from execution context with its actual provenance', () => {
    const data = evidence(['byok', 'gateway', 'local'].map(mode => run(mode, {
      metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, inferenceMode: 'incorrect-metadata' },
      executionContext: { inferenceMode: mode, fileAccess: { workspaceRoot: '/project' } },
    })));
    data.runs.push(run('missing', { metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, inferenceMode: 'incorrect-metadata' } }));
    const cards = buildMemoryIndex(data, 'source').cards;
    expect(cards.map(card => card.scope.inferenceMode?.value ?? null)).toEqual(['byok', 'gateway', 'local', null]);
    expect(cards[0].scope.inferenceMode?.evidence).toMatchObject({ recordKind: 'runs', key: 'byok', field: 'executionContext.inferenceMode' });
  });

  it.each(['failed', 'cancelled'])('retains %s orchestrations when the final stage never materializes', status => {
    const data = evidence([run('earlier'), run('terminal', { status, errorCode: 'TOOL_ERROR', errorMessage: 'Terminal contributor error' })]);
    delete data.runs[1].record.result;
    data.stages = [
      { key: 'earlier-stage', record: { executionId: 'execution', nodeId: 'earlier', runId: 'earlier', dependencies: [], upstreamRunIds: [], status: 'succeeded' } },
      { key: 'terminal-stage', record: { executionId: 'execution', nodeId: 'terminal', runId: 'terminal', dependencies: ['earlier'], upstreamRunIds: ['earlier'], status } },
      { key: 'final-stage', record: { executionId: 'execution', nodeId: 'final', runId: 'not-created', dependencies: ['terminal'], upstreamRunIds: [], status: 'skipped' } },
    ];
    data.orchestrations = [{ key: 'execution', record: { status, request: { goal: 'Inspect timeout report' }, plan: { finalNodeId: 'final' } } }];
    const index = buildMemoryIndex(data, 'source');
    expect(index.cards).toHaveLength(1);
    const card = index.cards[0];
    expect(card).toMatchObject({ subjectKind: 'orchestration', subjectId: 'execution', outcome: { status: { value: status }, result: { presence: 'missing', evidence: { key: 'terminal', field: 'result' } } } });
    expect(card.observations.errors).toMatchObject([{ code: 'TOOL_ERROR', message: 'Terminal contributor error', evidence: { key: 'terminal' } }]);
    expect(card.execution.contributors.map(item => item.runId)).toEqual(['earlier', 'terminal']);
    expect(card.links.filter(item => item.kind === 'stage').map(item => item.id)).toEqual(['earlier', 'terminal']);
    expect(card.links.some(item => item.kind === 'final-result')).toBe(false);
    expect(card.warnings).toContain('observations_cover_terminal_run_only');
    expect(card.warnings).not.toContain('observations_cover_final_run_only');
    expect(searchMemory(index, 'timeout', { ...scope, kind: 'orchestration' })).toHaveLength(1);
    data.stages[2].record.status = status;
    data.runs.push(run('not-created', { status, errorMessage: 'Final stage error' }));
    const final = buildMemoryIndex(data, 'source').cards[0];
    expect(final.observations.errors[0]).toMatchObject({ message: 'Final stage error', evidence: { key: 'not-created' } });
    expect(final.links).toContainEqual(expect.objectContaining({ kind: 'final-result', id: 'not-created' }));
    expect(final.warnings).toContain('observations_cover_final_run_only');
    data.runs.pop();
    data.stages[2].record.status = 'skipped';
    data.orchestrations[0].record.plan = { finalNodeId: 'unknown-final' };
    expect(buildMemoryIndex(data, 'source').cards).toEqual([]);
    data.orchestrations[0].record.plan = { finalNodeId: 'final' };
    data.runs[1].record.status = 'succeeded';
    expect(buildMemoryIndex(data, 'source').cards).toEqual([]);
    data.runs[1].record.status = status;
    data.orchestrations[0].record.status = 'succeeded';
    expect(buildMemoryIndex(data, 'source').cards).toEqual([]);
    data.orchestrations[0].record.status = status;
    data.runs[0].record.metadata = {};
    expect(buildMemoryIndex(data, 'source').cards).toEqual([]);
  });

  it('requires complete fingerprinted orchestration contributors, not a catalog fingerprint', () => {
    const data = evidence([run('stage-a'), run('final'), run('uncovered-child', { metadata: {}, rootRunId: 'stage-a', parentRunId: 'stage-a' })]);
    data.stages = [
      { key: '["execution","a"]', record: { executionId: 'execution', nodeId: 'a', runId: 'stage-a', dependencies: [], upstreamRunIds: [], status: 'succeeded' } },
      { key: '["execution","final"]', record: { executionId: 'execution', nodeId: 'final', runId: 'final', dependencies: ['a'], upstreamRunIds: ['stage-a'], status: 'succeeded' } },
    ];
    data.orchestrations = [{ key: 'execution', record: { id: 'execution', status: 'succeeded', catalogFingerprint: 'catalog-only', request: { goal: 'Inspect timeout report' }, plan: { finalNodeId: 'final' } } }];
    const index = buildMemoryIndex(data, 'source');
    expect(index.cards).toHaveLength(1);
    expect(index.cards[0].execution.agentConfigurationFingerprint).toBeNull();
    expect(index.cards[0].execution.contributors.map(item => item.nodeId)).toEqual(['a', 'final']);
    expect(index.cards[0].warnings).toContain('descendant_fingerprint_coverage_incomplete');
    expect(searchMemory(index, 'timeout', scope)).toEqual([]);
    expect(searchMemory(index, 'timeout', { ...scope, kind: 'orchestration' })[0].fingerprintMatch).toBe('contributor map');
    data.orchestrations[0].record.request = { goal: 'Inspect timeout report', options: { metadata: { taskPreparation: { originalObjective: 'Diagnose intermittent retries', preparedObjective: 'Inspect timeout report' } } } };
    const prepared = buildMemoryIndex(data, 'source');
    expect(prepared.cards[0].intent.original).toMatchObject({ value: 'Diagnose intermittent retries', evidence: { recordKind: 'orchestrations', key: 'execution', field: 'request.options.metadata.taskPreparation.originalObjective' } });
    expect(prepared.cards[0].intent.prepared?.value).toBe('Inspect timeout report');
    expect(prepared.cards[0].intent.effective?.evidence.field).toBe('request.goal');
    expect(searchMemory(prepared, 'intermittent', { ...scope, kind: 'orchestration' })[0].matchedFields).toEqual(['original']);
    data.runs[0].record.metadata = {};
    expect(buildMemoryIndex(data, 'source').cards).toEqual([]);
  });

  it('bounds and redacts untrusted excerpts and never searches results, prior assistant messages, or instructions', () => {
    const data = evidence([run('task', { result: { apiKey: 'private credential', answer: '\x1b]52;c;clipboard\x07 <think>private reasoning</think> result-only-keyword' }, metadata: { agentId: 'researcher', agentConfigurationFingerprint: fingerprint, instructions: 'system-only-keyword' } })]);
    const index = buildMemoryIndex(data, 'source');
    const card = index.cards[0];
    expect(card.outcome.result.redacted).toBe(true);
    expect(card.outcome.result.preview).not.toContain('private credential');
    expect(card.outcome.result.preview).not.toContain('private reasoning');
    expect(card.outcome.result.preview).not.toContain('\x1b');
    expect(searchMemory(index, 'result-only-keyword system-only-keyword', scope)).toEqual([]);
    data.runs[0].record.goal = 'a'.repeat(5000);
    expect(buildMemoryIndex(data, 'source').cards[0].intent.effective).toMatchObject({ truncated: true, value: 'a'.repeat(4000) });
  });
});
