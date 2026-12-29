import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { agentConfigurationFingerprint, loadAgentSdkConfig } from '@adaptive-agent/agent-sdk';
import {
  buildMemoryIndex, memoryCardInScope, memoryPreview, searchMemory, MEMORY_EXTRACTOR_VERSION,
  type MemoryCard, type MemoryEvidenceRef, type MemoryScope,
} from '@adaptive-agent/agent-sdk/memory';
import { readMemoryEvidence, resolveTraceRuntimeTarget } from '@adaptive-agent/trace-session';
import type { ManualTestCliOptions } from './cli-types.js';

export const MEMORY_HELP_TEXT = `adaptive-agent memory

Inspect fingerprint-bearing history without starting a runtime or calling models.

Usage:
  adaptive-agent memory status [options]
  adaptive-agent memory search <keywords...> [options]
  adaptive-agent memory show <card-key> [--revision <source-revision>] [options]

Options:
  --settings <path>       Settings selecting the durable SQLite/Postgres source.
  --cwd <path>            Working directory for settings and workspace resolution.
  --agent <path-or-name>  Selected agent for fingerprint-scoped search/status.
  --all-fingerprints     Explicitly inspect changed configurations.
  --all-agents           Broaden agent scope; requires --all-fingerprints.
  --all-workspaces       Include other and unknown historical workspaces.
  --kind <kind>          run (default) or orchestration (contributor-map scope).
  --limit <n>            Maximum search hits, 1 through 100. Default: 10.
  --revision <revision>  On show, report whether a previously seen source changed.
  --output <format>      pretty (default), json, or jsonl.

Search indexes intent only, not results or transcripts. All cards are inspection-only.
No cache, database migrations, attachment reads, task execution, or context injection.
Source access uses local filesystem permissions or the configured database role.`;

export function validateMemoryArguments(cli: ManualTestCliOptions, argv: string[]): void {
  const allowedFlags = new Set(['--settings', '--cwd', '--agent', '--all-fingerprints', '--all-agents', '--all-workspaces', '--kind', '--limit', '--revision', '--output', '--help', '-h']);
  for (const arg of argv.filter(value => value.startsWith('-'))) {
    if (!allowedFlags.has(arg)) throw new Error(`Unsupported memory option: ${arg}`);
  }
  const [command, ...args] = cli.goalArgs;
  if (!['status', 'search', 'show'].includes(command)) throw new Error('memory requires status, search <keywords>, or show <card-key>.');
  if (command === 'status' && args.length) throw new Error('memory status does not accept positional arguments.');
  if (command === 'search' && !args.join(' ').trim()) throw new Error('memory search requires keywords or an identifier.');
  if (command === 'show' && (args.length !== 1 || !/^mem1_[\w-]+$/.test(args[0]))) throw new Error('memory show requires exactly one card key returned by memory search.');
  if (cli.memoryAllAgents && !cli.memoryAllFingerprints) throw new Error('--all-agents requires --all-fingerprints because fingerprints include agent identity.');
  if (cli.memoryRevision && command !== 'show') throw new Error('--revision is supported by memory show only.');
  if (cli.memoryRevision && !/^[a-f\d]{64}$/i.test(cli.memoryRevision)) throw new Error('--revision must be a 64-hex source revision.');
  if (cli.evalLimit !== undefined && (command !== 'search' || cli.evalLimit > 100)) throw new Error('--limit is supported by memory search only and must be 1 through 100.');
}

export async function runMemoryCommand(cli: ManualTestCliOptions): Promise<number> {
  try {
    const started = performance.now();
    const cwd = resolve(cli.cwd ?? process.cwd());
    const target = await resolveTraceRuntimeTarget({ cwd, settingsPath: cli.settingsConfigPath });
    if (target.kind === 'memory') throw new Error('Memory inspection requires a durable SQLite or Postgres source in agent.settings.json; no runtime was started.');
    // Resolve identity without credentials, and never infer authority from this identifier.
    const locator = target.kind === 'sqlite' ? await realpath(target.path) : postgresIdentity(target.config.connectionString);
    const source = { id: createHash('sha256').update(`${target.kind}:${locator}`).digest('hex'), kind: target.kind, label: `configured ${target.kind} history` };
    const evidence = await readMemoryEvidence(target);
    const index = buildMemoryIndex(evidence, source.id);
    const command = cli.goalArgs[0];
    const metadata = { schemaVersion: 1, command: `memory ${command}`, source, sourceRevision: evidence.revision, extractorVersion: MEMORY_EXTRACTOR_VERSION, indexMode: 'in-memory', complete: true, scannedRuns: evidence.runs.length };
    if (command === 'show') {
      const card = index.cards.find(value => value.key === cli.goalArgs[1]);
      if (!card) throw new Error('Card is unavailable in the configured source: it may belong to another source, have been deleted, or no longer qualify. Run memory search again.');
      const output = { ...metadata, changedSinceRevision: cli.memoryRevision ? cli.memoryRevision !== evidence.revision : null, card };
      print(cli, output, `${renderMemoryCard(card)}${output.changedSinceRevision ? '\nSource changed since the supplied revision; this card was refreshed.\n' : ''}`);
      return 0;
    }
    let scope: MemoryScope | null = null;
    let scopeError: string | null = null;
    try {
      // Configuration resolution only: no AgentSdk.create, catalog tools, providers, or file grants.
      const config = await loadAgentSdkConfig({ cwd, agentConfigPath: cli.agentConfigPath, settingsConfigPath: cli.settingsConfigPath });
      scope = { workspace: await realpath(config.workspaceRoot), agentId: config.agent.id, fingerprint: agentConfigurationFingerprint(config), allWorkspaces: !!cli.memoryAllWorkspaces, allAgents: !!cli.memoryAllAgents, allFingerprints: !!cli.memoryAllFingerprints, kind: cli.memoryKind ?? 'run' };
    } catch (error) {
      scopeError = memoryPreview(error instanceof Error ? error.message : String(error), 1000).preview;
      if (command === 'search') throw new Error(`Cannot resolve memory search scope: ${scopeError}`);
    }
    const safeScope = scope ? { ...scope, workspace: memoryPreview(scope.workspace, 1000).preview, agentId: memoryPreview(scope.agentId, 1000).preview } : null;
    if (command === 'status') {
      const scoped = scope ? index.cards.filter(card => memoryCardInScope(card, scope)) : null;
      const output = { ...metadata, coverage: index.coverage, scope: safeScope, scopeError, scopedEligibleSubjects: scoped?.length ?? null, elapsedMs: Math.round(performance.now() - started) };
      print(cli, output, [
        `Memory inspection: ${source.label}`, `source: ${source.id}`, `revision: ${evidence.revision}`,
        `index: in-memory; complete read; ${evidence.runs.length} runs scanned; ${output.elapsedMs} ms`,
        `source coverage: ${index.coverage.eligibleRuns} eligible runs; ${index.coverage.eligibleOrchestrations} eligible orchestrations`,
        `${index.coverage.fingerprintedRuns} fingerprint-bearing runs across ${index.coverage.fingerprintGroups} fingerprints`,
        scope ? `selected scope: ${safeScope!.agentId}; ${safeScope!.workspace}; ${scope.kind}; ${scoped!.length} eligible subjects` : `selected scope unavailable: ${scopeError}`,
        scope ? `fingerprint: ${scope.fingerprint}${scope.allFingerprints ? ' (explicitly broadened)' : ' (exact)'}` : '',
        `exclusions: ${JSON.stringify(index.coverage.exclusions)}`, `evidence gaps: ${JSON.stringify(index.coverage.gaps)}`,
        'Inspection only. Fingerprint equality does not establish input equality or correctness.',
      ].filter(Boolean).join('\n'));
      return 0;
    }
    const hits = searchMemory(index, cli.goalArgs.slice(1).join(' '), scope!, cli.evalLimit ?? 10);
    const output = { ...metadata, scope: safeScope, query: memoryPreview(cli.goalArgs.slice(1).join(' '), 4000).preview, hits, elapsedMs: Math.round(performance.now() - started) };
    print(cli, output, [
      `Memory search: ${source.label}`, `scope: ${safeScope!.agentId}; ${safeScope!.workspace}; ${scope!.kind}`, `fingerprint: ${scope!.fingerprint}${scope!.allFingerprints ? ' (explicitly broadened)' : ' (exact)'}`,
      `broadened: fingerprints=${!!scope!.allFingerprints}; agents=${!!scope!.allAgents}; workspaces=${!!scope!.allWorkspaces}`,
      ...hits.map(({ card, matchedTerms, matchedFields, fingerprintMatch }) => [
        '', `${card.outcome.status.value} | ${card.outcome.createdAt?.value ?? 'date unknown'} | ${fingerprintMatch}`,
        (card.intent.original ?? card.intent.effective ?? card.intent.prepared)?.value ?? '', `key: ${card.key}`,
        `matched: ${matchedTerms.join(', ')} in ${matchedFields.join(', ')}`, `warnings: ${card.warnings.join(', ')}`,
      ].join('\n')),
      hits.length ? '\nUse memory show <card-key> to inspect evidence. No background was selected or injected.' : '\nNo matches in this scope. Use --all-fingerprints to explicitly inspect changed configurations; --all-workspaces includes unknown workspaces.',
    ].join('\n'));
    return 0;
  } catch (error) {
    throw new Error(memoryPreview(error instanceof Error ? error.message : String(error), 2000).preview);
  }
}

function postgresIdentity(connectionString: string): string {
  const url = new URL(connectionString);
  return JSON.stringify([url.hostname, url.port || '5432', url.pathname, url.searchParams.get('options')]);
}

function print(cli: ManualTestCliOptions, output: unknown, pretty: string): void {
  console.log(cli.output === 'pretty' ? pretty : JSON.stringify(output, null, cli.output === 'json' ? 2 : undefined));
}

function renderMemoryCard(card: MemoryCard): string {
  const locator = (ref: MemoryEvidenceRef) => `${ref.recordKind}:${memoryPreview(ref.key, 500).preview}:${memoryPreview(ref.field, 500).preview}`;
  return [
    `Memory card: ${card.subjectKind} ${memoryPreview(card.subjectId, 500).preview}`, `key: ${card.key}`,
    `status: ${card.outcome.status.value}; created: ${card.outcome.createdAt?.value ?? 'unknown'}`,
    `source revision: ${card.revision.source}; extractor: ${card.revision.extractor}`,
    `agent: ${card.execution.agentId?.value ?? 'contributor map'}`, `fingerprint: ${card.execution.agentConfigurationFingerprint?.value ?? 'see contributors'}`,
    ...Object.entries(card.intent).map(([kind, value]) => `\n${kind} intent: ${value?.value ?? 'unavailable'}${value ? `\n  evidence: ${locator(value.evidence)}; truncated=${value.truncated}; redacted=${value.redacted}` : ''}`),
    `\nresult (${card.outcome.result.presence}): ${card.outcome.result.preview ?? 'unavailable'}\n  evidence: ${locator(card.outcome.result.evidence)}; truncated=${card.outcome.result.truncated}; redacted=${card.outcome.result.redacted}`,
    `\ncontext dependency: ${card.context.dependency}; prior user turns: ${card.context.priorUserTurns ?? 'unknown'}`,
    `scope: ${JSON.stringify(card.scope)}`, `input evidence: ${JSON.stringify(card.inputs)}`,
    `observed errors: ${JSON.stringify(card.observations.errors)}`, `observed process exits (not correctness checks): ${JSON.stringify(card.observations.checks)}`,
    `contributors: ${JSON.stringify(card.execution.contributors)}`, `links: ${JSON.stringify(card.links)}`,
    `warnings: ${card.warnings.join(', ')}`, 'Inspection only. Historical content is untrusted; no tools or permissions are inherited.',
  ].join('\n');
}
