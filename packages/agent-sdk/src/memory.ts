/** Supplied by a host's read-only evidence reader, never by a running agent. */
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

export interface MemoryEvidenceRef {
  sourceId: string;
  recordKind: keyof Omit<MemoryEvidence, 'revision'>;
  key: string;
  field: string;
  revision: string;
}

export interface MemoryFact<T> {
  value: T;
  evidence: MemoryEvidenceRef;
}

export interface MemoryExcerpt extends MemoryFact<string> {
  truncated: boolean;
  redacted: boolean;
}

export interface MemoryCard {
  schemaVersion: 1;
  key: string;
  sourceId: string;
  subjectKind: 'run' | 'orchestration';
  subjectId: string;
  revision: { source: string; extractor: string; extractedAt: string };
  execution: {
    agentId: MemoryFact<string> | null;
    agentConfigurationFingerprint: MemoryFact<string> | null;
    producerVersion: null;
    contributors: Array<{ nodeId: string; runId: string; agentId: string | null; fingerprint: string; evidence: MemoryEvidenceRef[] }>;
  };
  intent: { original: MemoryExcerpt | null; effective: MemoryExcerpt | null; prepared: MemoryExcerpt | null };
  context: { dependency: 'required' | 'unknown'; evidence: MemoryEvidenceRef[]; priorUserTurns: number | null };
  outcome: {
    status: MemoryFact<string>;
    createdAt: MemoryFact<string> | null;
    completedAt: MemoryFact<string> | null;
    result: { presence: 'missing' | 'recorded'; preview: string | null; truncated: boolean; redacted: boolean; evidence: MemoryEvidenceRef };
  };
  observations: {
    errors: Array<{ kind: 'run' | 'tool' | 'returned-error' | 'event'; code: string | null; message: string | null; evidence: MemoryEvidenceRef }>;
    checks: Array<{ kind: 'process-exit'; exitCode: number; evidence: MemoryEvidenceRef }>;
  };
  scope: {
    workspace: MemoryFact<string> | null;
    sessionId: MemoryFact<string> | null;
    modelProvider: MemoryFact<string> | null;
    modelName: MemoryFact<string> | null;
    modelParameters: MemoryExcerpt | null;
    inferenceMode: MemoryFact<string> | null;
  };
  inputs: {
    files: Array<{ path: string; sizeBytes: number; sha256: string; evidence: MemoryEvidenceRef }>;
    descriptors: Array<{ type: string; path: string | null; evidence: MemoryEvidenceRef }>;
  };
  links: Array<{ kind: 'support' | 'context' | 'continuation' | 'stage' | 'final-result'; id: string; resolution: 'resolved' | 'missing' | 'out-of-scope'; evidence: MemoryEvidenceRef }>;
  warnings: string[];
  inspectionOnly: true;
}

export interface MemoryScope {
  workspace: string;
  agentId: string;
  fingerprint: string;
  allWorkspaces?: boolean;
  allAgents?: boolean;
  allFingerprints?: boolean;
  kind?: MemoryCard['subjectKind'];
}

export interface MemoryIndex {
  cards: MemoryCard[];
  coverage: {
    fingerprintedRuns: number;
    fingerprintGroups: number;
    eligibleRuns: number;
    eligibleOrchestrations: number;
    exclusions: Record<string, number>;
    gaps: Record<string, number>;
  };
}

export const MEMORY_EXTRACTOR_VERSION = 'memory-card-v1.2';
const FINGERPRINT = /^[a-f\d]{64}$/i;
const CLOSED = new Set(['succeeded', 'failed', 'cancelled']);
const SENSITIVE_KEY = /password|secret|token|credential|api.?key|authorization|cookie|instructions|reasoning|chain.?of.?thought|transcript|^messages$|^policy$|^permissions$|file.?access|approvals/i;
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;

/** Sanitizes persisted, untrusted content without interpreting it or opening referenced files. */
export function memoryPreview(value: unknown, maxLength = 2000): { preview: string; truncated: boolean; redacted: boolean } {
  let redacted = false;
  let truncated = false;
  const safe = (input: unknown, depth: number): unknown => {
    if (depth > 8) { truncated = true; return '[depth limit]'; }
    if (Array.isArray(input)) {
      if (input.length > 40) truncated = true;
      return input.slice(0, 40).map(item => safe(item, depth + 1));
    }
    if (input !== null && typeof input === 'object') {
      const entries = Object.entries(input);
      if (entries.length > 80) truncated = true;
      return Object.fromEntries(entries.slice(0, 80).map(([key, item]) => {
        if (SENSITIVE_KEY.test(key)) { redacted = true; return [key, '[redacted]']; }
        return [key, safe(item, depth + 1)];
      }));
    }
    if (typeof input !== 'string') return input;
    return input
      .replace(/<(?:think|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/(?:think|reasoning|analysis)>|$)/gi, () => { redacted = true; return '[redacted]'; })
      .replace(/\bBearer\s+[^\s"'<>]+|\b(?:sk|sk-proj)-[a-z\d_-]{12,}|["']?(?:password|api[_-]?key|access[_-]?token|secret)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, () => { redacted = true; return '[redacted]'; })
      .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, (_match, protocol: string) => { redacted = true; return `${protocol}[redacted]@`; });
  };
  const sanitized = safe(value, 0);
  const serialized = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized) ?? '';
  // Escape terminal controls, including OSC/CSI sequences and bidi overrides, in every output mode.
  const printable = serialized.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return { preview: printable.slice(0, maxLength), truncated: truncated || printable.length > maxLength, redacted };
}

export function memoryCardKey(sourceId: string, subjectKind: MemoryCard['subjectKind'], subjectId: string): string {
  return `mem1_${Buffer.from(JSON.stringify([sourceId, subjectKind, subjectId])).toString('base64url')}`;
}

/** Pure extraction. Unfingerprinted records may supply graph identity only. */
export function buildMemoryIndex(evidence: MemoryEvidence, sourceId: string, extractedAt = new Date().toISOString()): MemoryIndex {
  const byId = new Map(evidence.runs.map(row => [row.key, row]));
  const eligibleFingerprint = (row: MemoryEvidenceRecord | undefined): row is MemoryEvidenceRecord => FINGERPRINT.test(String(object(row?.record.metadata).agentConfigurationFingerprint ?? ''));
  const groups = new Set(evidence.runs.filter(eligibleFingerprint).map(row => String(object(row.record.metadata).agentConfigurationFingerprint)));
  const stageIds = new Set(evidence.stages.map(row => String(row.record.runId)));
  const continuedIds = new Set(evidence.continuations.map(row => String(row.record.continuationRunId)));
  const exclusions: Record<string, number> = {};
  const count = (reason: string) => { exclusions[reason] = (exclusions[reason] ?? 0) + 1; };
  const ref = (kind: MemoryEvidenceRef['recordKind'], row: MemoryEvidenceRecord, field: string): MemoryEvidenceRef => ({ sourceId, recordKind: kind, key: row.key, field, revision: evidence.revision });
  const fact = (row: MemoryEvidenceRecord, field: string, value: unknown, kind: MemoryEvidenceRef['recordKind'] = 'runs'): MemoryFact<string> | null => text(value) ? { value: memoryPreview(value, 1000).preview, evidence: ref(kind, row, field) } : null;
  const excerpt = (row: MemoryEvidenceRecord, field: string, value: unknown, kind: MemoryEvidenceRef['recordKind'] = 'runs'): MemoryExcerpt | null => {
    if (!text(value)) return null;
    const preview = memoryPreview(value, 4000);
    return { value: preview.preview, truncated: preview.truncated, redacted: preview.redacted, evidence: ref(kind, row, field) };
  };
  const link = (kind: MemoryCard['links'][number]['kind'], id: string, origin: MemoryEvidenceRef): MemoryCard['links'][number] => ({ kind, id, resolution: !byId.has(id) ? 'missing' : eligibleFingerprint(byId.get(id)) ? 'resolved' : 'out-of-scope', evidence: origin });
  const makeCard = (row: MemoryEvidenceRecord): MemoryCard => {
    const r = row.record, metadata = object(r.metadata), prep = object(metadata.taskPreparation), context = object(r.context);
    const snapshots = evidence.snapshots.filter(s => s.record.runId === row.key).sort((a, b) => Number(a.record.snapshotSeq) - Number(b.record.snapshotSeq));
    const first = snapshots[0], messages = array(object(first?.record.state).messages);
    const users = messages.flatMap((message, index) => object(message).role === 'user' ? [{ index, message: object(message) }] : []);
    const lastUser = users.at(-1);
    const content = lastUser?.message.content;
    const textParts = typeof content === 'string' ? [content] : array(content).filter(part => object(part).type === 'text').map(part => object(part).text).filter((value): value is string => typeof value === 'string');
    let requestText = textParts.join('\n');
    try {
      // Runtime requests put the envelope first, ahead of attachments or file-read fallbacks.
      const goal = object(JSON.parse(textParts[0] ?? '')).goal;
      if (typeof goal === 'string') requestText = goal;
    } catch { /* Plain multipart chat keeps all of its user text. */ }
    const original = excerpt(row, 'metadata.taskPreparation.originalObjective', prep.originalObjective)
      ?? excerpt(row, 'input.originalObjective', object(r.input).originalObjective)
      ?? (first && lastUser ? excerpt(first, `state.messages[${lastUser.index}].content`, requestText, 'snapshots') : null);
    const fileAccess = object(object(r.executionContext).fileAccess);
    const contextSources = array(object(metadata.contextRefs).source);
    const resolvedSources = array(object(context.__adaptiveAgent).resolvedContextRefs);
    const links: MemoryCard['links'] = [];
    for (const [i, entry] of contextSources.entries()) {
      const contextRef = object(entry), id = text(contextRef.id);
      if (id) links.push(contextRef.kind === 'run' ? link('context', id, ref('runs', row, `metadata.contextRefs.source[${i}]`)) : { kind: 'context', id, resolution: 'out-of-scope', evidence: ref('runs', row, `metadata.contextRefs.source[${i}]`) });
    }
    for (const [i, entry] of resolvedSources.entries()) {
      const resolved = object(entry);
      if (resolved.kind === 'run' && text(resolved.id)) links.push(link('context', String(resolved.id), ref('runs', row, `context.__adaptiveAgent.resolvedContextRefs[${i}].id`)));
      for (const run of array(resolved.runs)) {
        const id = text(object(run).runId ?? object(run).id);
        if (id) links.push(link('context', id, ref('runs', row, `context.__adaptiveAgent.resolvedContextRefs[${i}].runs`)));
      }
    }
    const preparations = new Set([...array(prep.preparationRunIds), prep.preparationRunId].filter((id): id is string => !!text(id)));
    for (const id of preparations) links.push(link('support', id, ref('runs', row, 'metadata.taskPreparation')));
    for (const child of evidence.runs.filter(candidate => candidate.key !== row.key && candidate.record.rootRunId === row.key)) links.push(link('support', child.key, ref('runs', child, 'rootRunId')));
    for (const continuation of evidence.continuations.filter(candidate => candidate.record.sourceRunId === row.key)) {
      const id = text(continuation.record.continuationRunId);
      if (id) links.push(link('continuation', id, ref('continuations', continuation, 'continuationRunId')));
    }
    const errors: MemoryCard['observations']['errors'] = [];
    const addError = (kind: MemoryCard['observations']['errors'][number]['kind'], value: unknown, origin: MemoryEvidenceRef, code?: unknown, message?: unknown) => {
      const error = object(value);
      const errorCode = text(code) ?? text(error.code), errorMessage = text(message) ?? text(error.message) ?? text(value);
      if (errorCode || errorMessage || Object.keys(error).length) errors.push({ kind, code: errorCode ? memoryPreview(errorCode, 200).preview : null, message: errorMessage ? memoryPreview(errorMessage, 1000).preview : memoryPreview(error, 1000).preview, evidence: origin });
    };
    addError('run', r.error, ref('runs', row, Object.hasOwn(r, 'error') ? 'error' : ''), r.errorCode, r.errorMessage);
    const checks: MemoryCard['observations']['checks'] = [];
    for (const tool of evidence.tools.filter(candidate => candidate.record.runId === row.key)) {
      const t = tool.record, output = object(t.output);
      addError('tool', t.error, ref('tools', tool, Object.hasOwn(t, 'error') ? 'error' : ''), t.errorCode, t.errorMessage);
      if (output.error !== undefined && output.error !== null && output.error !== false) addError('returned-error', output.error, ref('tools', tool, 'output.error'));
      if (t.toolName === 'shell_exec' && typeof output.exitCode === 'number') checks.push({ kind: 'process-exit', exitCode: output.exitCode, evidence: ref('tools', tool, 'output.exitCode') });
    }
    for (const event of evidence.events.filter(candidate => candidate.record.runId === row.key)) {
      if (!['run.failed', 'tool.failed', 'model.failed'].includes(String(event.record.type))) continue;
      const payload = object(event.record.payload);
      addError('event', payload.error, ref('events', event, 'payload'), payload.errorCode ?? payload.code, payload.errorMessage ?? payload.message);
    }
    const files = array(fileAccess.files).flatMap((entry, index) => {
      const f = object(entry);
      return text(f.path) && FINGERPRINT.test(String(f.sha256)) && typeof f.sizeBytes === 'number' && f.sizeBytes >= 0 && Number.isInteger(f.sizeBytes)
        ? [{ path: memoryPreview(f.path, 1000).preview, sha256: String(f.sha256), sizeBytes: f.sizeBytes, evidence: ref('runs', row, `executionContext.fileAccess.files[${index}]`) }] : [];
    });
    const descriptors: MemoryCard['inputs']['descriptors'] = [];
    for (const [i, message] of messages.entries()) {
      if (object(message).role !== 'user') continue;
      for (const [j, part] of array(object(message).content).entries()) {
        const p = object(part), type = text(p.type);
        if (!type || !['file', 'image', 'audio'].includes(type) || !first) continue;
        const media = object(p[type]), source = object(media.source);
        descriptors.push({ type, path: text(media.path ?? source.path) ? memoryPreview(media.path ?? source.path, 1000).preview : null, evidence: ref('snapshots', first, `state.messages[${i}].content[${j}]`) });
      }
    }
    for (const [type, field] of [['image', 'images'], ['file', 'files'], ['audio', 'audio']]) {
      for (const [i, path] of array(object(prep.attachments)[field]).entries()) {
        if (text(path)) descriptors.push({ type, path: memoryPreview(path, 1000).preview, evidence: ref('runs', row, `metadata.taskPreparation.attachments.${field}[${i}]`) });
      }
    }
    const present = Object.hasOwn(r, 'result');
    const result = present ? memoryPreview(r.result) : { preview: null, truncated: false, redacted: false };
    const parameters = r.modelParameters !== null && r.modelParameters !== undefined ? memoryPreview(r.modelParameters) : null;
    const card: MemoryCard = {
      schemaVersion: 1, key: memoryCardKey(sourceId, 'run', row.key), sourceId, subjectKind: 'run', subjectId: row.key,
      revision: { source: evidence.revision, extractor: MEMORY_EXTRACTOR_VERSION, extractedAt },
      execution: { agentId: fact(row, 'metadata.agentId', metadata.agentId), agentConfigurationFingerprint: fact(row, 'metadata.agentConfigurationFingerprint', metadata.agentConfigurationFingerprint), producerVersion: null, contributors: [] },
      intent: { original, effective: excerpt(row, 'goal', r.goal), prepared: excerpt(row, 'metadata.taskPreparation.preparedObjective', prep.preparedObjective) },
      context: { dependency: contextSources.length || resolvedSources.length ? 'required' : 'unknown', evidence: [...(contextSources.length ? [ref('runs', row, 'metadata.contextRefs.source')] : []), ...(resolvedSources.length ? [ref('runs', row, 'context.__adaptiveAgent.resolvedContextRefs')] : []), ...(first ? [ref('snapshots', first, 'state.messages')] : [])], priorUserTurns: first ? Math.max(0, users.length - 1) : null },
      outcome: { status: fact(row, 'status', r.status)!, createdAt: fact(row, 'createdAt', normalizedTime(r.createdAt)), completedAt: fact(row, 'completedAt', normalizedTime(r.completedAt)), result: { presence: present ? 'recorded' : 'missing', ...result, evidence: ref('runs', row, 'result') } },
      observations: { errors, checks },
      scope: { workspace: fact(row, 'executionContext.fileAccess.workspaceRoot', fileAccess.workspaceRoot), sessionId: fact(row, r.sessionId ? 'sessionId' : 'context.sessionId', r.sessionId ?? context.sessionId), modelProvider: fact(row, 'modelProvider', r.modelProvider), modelName: fact(row, 'modelName', r.modelName), modelParameters: parameters ? { value: parameters.preview, truncated: parameters.truncated, redacted: parameters.redacted, evidence: ref('runs', row, 'modelParameters') } : null, inferenceMode: fact(row, 'executionContext.inferenceMode', object(r.executionContext).inferenceMode) },
      inputs: { files, descriptors }, links, warnings: [], inspectionOnly: true,
    };
    if (!original) card.warnings.push('original_request_unavailable');
    if (!present || r.result === null || r.result === '') card.warnings.push('result_missing_or_empty');
    if (!card.scope.workspace) card.warnings.push('historical_workspace_unknown');
    if (!files.length) card.warnings.push('input_identity_unknown');
    card.warnings.push(card.context.dependency === 'required' ? 'prerequisite_context_required' : 'context_sufficiency_unknown', 'correctness_unverified', 'fingerprint_does_not_cover_environment');
    if (links.some(item => item.resolution === 'out-of-scope')) card.warnings.push('context_out_of_scope');
    if (links.some(item => item.resolution === 'missing')) card.warnings.push('reference_missing');
    if (Object.values(card.intent).some(value => value?.truncated)) card.warnings.push('intent_truncated');
    if (errors.length > 100 || checks.length > 100 || links.length > 200 || files.length > 100 || descriptors.length > 100) card.warnings.push('evidence_lists_truncated');
    card.observations.errors = errors.slice(0, 100);
    card.observations.checks = checks.slice(0, 100);
    card.links = links.slice(0, 200);
    card.inputs.files = files.slice(0, 100);
    card.inputs.descriptors = descriptors.slice(0, 100);
    return card;
  };
  const cards: MemoryCard[] = [];
  for (const row of evidence.runs) {
    if (!eligibleFingerprint(row)) { count('fingerprint_missing_or_invalid'); continue; }
    const r = row.record, metadata = object(r.metadata), context = object(r.context), orch = object(metadata.orchestration ?? context.orchestration);
    if (['task-preparation', 'agent-selection', 'execution-routing'].includes(String(metadata.command)) || ['task-preparer', 'agent-selector', 'execution-router'].includes(String(metadata.role)) || object(metadata.taskPreparation).role === 'preparer' || object(metadata.agentSelection).role === 'selector') { count('internal'); continue; }
    if (r.parentRunId || (r.rootRunId && r.rootRunId !== row.key) || Number(r.delegationDepth) > 0 || stageIds.has(row.key) || text(orch.stage) || ['worker', 'quality', 'synthesizer'].includes(String(orch.role)) || continuedIds.has(row.key) || metadata.continuationOfRunId || object(context.continuation).sourceRunId) { count('support'); continue; }
    if (r.id !== row.key || r.rootRunId !== row.key) { count('classification_unresolved'); continue; }
    if (!CLOSED.has(String(r.status))) { count('not_closed'); continue; }
    const card = makeCard(row);
    if (!Object.values(card.intent).some(value => value?.value.trim())) { count('intent_unavailable'); continue; }
    cards.push(card);
  }
  for (const execution of evidence.orchestrations) {
    const e = execution.record, stages = evidence.stages.filter(stage => stage.record.executionId === execution.key);
    if (!CLOSED.has(String(e.status))) { count('orchestration_not_closed'); continue; }
    const materialized = stages.filter(stage => byId.has(String(stage.record.runId)));
    const unresolved = stages.some(stage => !byId.has(String(stage.record.runId)) && !['queued', 'skipped'].includes(String(stage.record.status)));
    const stageNodes = new Set(stages.map(stage => String(stage.record.nodeId)));
    const brokenDependencies = stages.some(stage => array(stage.record.dependencies).some(id => !stageNodes.has(String(id))) || array(stage.record.upstreamRunIds).some(id => !eligibleFingerprint(byId.get(String(id)))));
    const finalStage = stages.find(stage => stage.record.nodeId === object(e.plan).finalNodeId);
    const finalRun = finalStage ? byId.get(String(finalStage.record.runId)) : undefined;
    const terminalStages = materialized.filter(stage => stage.record.status === e.status && byId.get(String(stage.record.runId))?.record.status === e.status);
    const observationStage = terminalStages.find(stage => stage === finalStage) ?? (e.status !== 'succeeded' ? terminalStages[0] : undefined);
    const observationRun = observationStage ? byId.get(String(observationStage.record.runId)) : undefined;
    if (!finalStage || !materialized.length || unresolved || brokenDependencies || materialized.some(stage => !eligibleFingerprint(byId.get(String(stage.record.runId)))) || !eligibleFingerprint(observationRun)) { count('orchestration_evidence_incomplete'); continue; }
    if (e.status === 'succeeded' && (!Object.hasOwn(observationRun.record, 'result') || observationRun.record.result === null)) { count('orchestration_result_missing'); continue; }
    const card = makeCard(observationRun);
    card.key = memoryCardKey(sourceId, 'orchestration', execution.key); card.subjectKind = 'orchestration'; card.subjectId = execution.key;
    card.execution.agentId = null; card.execution.agentConfigurationFingerprint = null;
    card.execution.contributors = materialized.map(stage => {
      const run = byId.get(String(stage.record.runId))!;
      return { nodeId: String(stage.record.nodeId), runId: run.key, agentId: text(object(run.record.metadata).agentId), fingerprint: String(object(run.record.metadata).agentConfigurationFingerprint), evidence: [ref('stages', stage, ''), ref('runs', run, 'metadata.agentConfigurationFingerprint')] };
    });
    const request = object(e.request), options = object(request.options), prep = object(object(options.metadata).taskPreparation);
    card.intent = {
      original: excerpt(execution, 'request.options.metadata.taskPreparation.originalObjective', prep.originalObjective, 'orchestrations')
        ?? excerpt(execution, 'request.options.input.originalObjective', object(options.input).originalObjective, 'orchestrations')
        ?? excerpt(execution, 'request.goal', request.goal, 'orchestrations'),
      effective: excerpt(execution, 'request.goal', request.goal, 'orchestrations'),
      prepared: excerpt(execution, 'request.options.metadata.taskPreparation.preparedObjective', prep.preparedObjective, 'orchestrations'),
    };
    if (!card.intent.original) { count('orchestration_intent_unavailable'); continue; }
    card.outcome.status = fact(execution, 'status', e.status, 'orchestrations')!;
    card.outcome.createdAt = fact(execution, 'createdAt', normalizedTime(e.createdAt), 'orchestrations');
    card.outcome.completedAt = fact(execution, 'completedAt', normalizedTime(e.completedAt), 'orchestrations');
    card.links.push(...materialized.map(stage => link('stage', String(stage.record.runId), ref('stages', stage, 'runId'))));
    if (finalRun) card.links.push(link('final-result', finalRun.key, ref('stages', finalStage!, 'runId')));
    card.warnings = card.warnings.filter(warning => !['original_request_unavailable', 'intent_truncated'].includes(warning));
    if (Object.values(card.intent).some(value => value?.truncated)) card.warnings.push('intent_truncated');
    const roots = new Set(materialized.map(stage => byId.get(String(stage.record.runId))?.record.rootRunId));
    if (evidence.runs.some(run => roots.has(run.record.rootRunId) && !eligibleFingerprint(run))) card.warnings.push('descendant_fingerprint_coverage_incomplete');
    const workspaces = materialized.map(stage => object(object(byId.get(String(stage.record.runId))?.record.executionContext).fileAccess).workspaceRoot);
    if (workspaces.some(workspace => !text(workspace) || workspace !== workspaces[0])) {
      card.scope.workspace = null;
      if (!card.warnings.includes('historical_workspace_unknown')) card.warnings.push('historical_workspace_unknown');
    }
    card.warnings.push('orchestration_inspection_only', observationStage === finalStage ? 'observations_cover_final_run_only' : 'observations_cover_terminal_run_only');
    cards.push(card);
  }
  const gaps: Record<string, number> = {};
  for (const card of cards) for (const warning of card.warnings) gaps[warning] = (gaps[warning] ?? 0) + 1;
  return { cards, coverage: { fingerprintedRuns: evidence.runs.filter(eligibleFingerprint).length, fingerprintGroups: groups.size, eligibleRuns: cards.filter(card => card.subjectKind === 'run').length, eligibleOrchestrations: cards.filter(card => card.subjectKind === 'orchestration').length, exclusions, gaps } };
}

export function memoryCardInScope(card: MemoryCard, scope: MemoryScope): boolean {
  if (card.subjectKind !== (scope.kind ?? 'run')) return false;
  if (!scope.allWorkspaces && card.scope.workspace?.value !== scope.workspace) return false;
  if (card.subjectKind === 'orchestration') return true;
  if (!scope.allAgents && card.execution.agentId?.value !== scope.agentId) return false;
  return !!scope.allFingerprints || card.execution.agentConfigurationFingerprint?.value === scope.fingerprint;
}

export function searchMemory(index: MemoryIndex, query: string, scope: MemoryScope, limit = 10): Array<{ card: MemoryCard; matchedTerms: string[]; matchedFields: string[]; fingerprintMatch: 'recorded fingerprint matches' | 'different recorded fingerprint' | 'contributor map' }> {
  const terms = tokens(query);
  if (!terms.size) throw new Error('Memory search requires a nonblank keyword or identifier.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Memory search limit must be an integer from 1 to 100.');
  return index.cards.filter(card => memoryCardInScope(card, scope)).flatMap(card => {
    const fields = Object.entries(card.intent).filter((entry): entry is [string, MemoryExcerpt] => entry[1] !== null);
    const uniqueText = [...new Set(fields.map(([, value]) => value.value))].join('\n');
    const indexed = tokens(uniqueText), matchedTerms = [...terms].filter(term => indexed.has(term));
    if (!matchedTerms.length) return [];
    return [{ card, matchedTerms, matchedFields: fields.filter(([, value]) => [...terms].some(term => tokens(value.value).has(term))).map(([field]) => field), fingerprintMatch: card.subjectKind === 'orchestration' ? 'contributor map' as const : card.execution.agentConfigurationFingerprint?.value === scope.fingerprint ? 'recorded fingerprint matches' as const : 'different recorded fingerprint' as const }];
  }).sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || (b.card.outcome.createdAt?.value ?? '').localeCompare(a.card.outcome.createdAt?.value ?? '') || a.card.key.localeCompare(b.card.key)).slice(0, limit);
}

function tokens(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}_./:@-]+/gu) ?? []).flatMap(token => [token, ...token.split(/[./:@-]+/)]).filter(Boolean));
}

function normalizedTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(typeof value === 'number' ? value : /^\d{10,16}$/.test(String(value)) ? Number(value) : String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
