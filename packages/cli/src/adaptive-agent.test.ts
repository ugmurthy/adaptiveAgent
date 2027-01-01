import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildCliAttachmentExecutionContext,
  buildInteractiveChatSpec,
  collectProviderWarnings,
  selectBenchmarkCases,
  loadBenchmarkCases,
  loadGaiaBenchmarkCases,
  loadManualTestSpec,
  main,
  parseCliArgs,
  formatCoordinatorDecompositionFailure,
  formatInteractiveChatResult,
  formatSwarmRunStatuses,
  formatSwarmExecutionPlan,
  formatSwarmSubtasks,
  renderStyledPrettyMessage,
  renderPrettyString,
  summarizeGaiaDryRunTasks,
} from './adaptive-agent.js';
import type { BenchmarkAttachmentType, BenchmarkCase, ManualTestCliOptions } from './adaptive-agent.js';
import { formatAgentEventSummary, summarizeAgentEvent } from './agent-event-rendering.js';
import {
  ADAPTIVE_AGENT_CLI_COMMANDS,
  ADAPTIVE_AGENT_CLI_SUBCOMMANDS,
  ADAPTIVE_AGENT_POSITIONAL_COMMANDS,
} from './cli-api.js';
import { extractToolProgressContent, printProgressEvent } from './cli-render.js';

const RUN_REF_ID = '11111111-1111-4111-8111-111111111111';
const BEFORE_RUN_ID = '22222222-2222-4222-8222-222222222222';
const AFTER_RUN_ID = '33333333-3333-4333-8333-333333333333';
const BUNDLE_RUN_ID = '44444444-4444-4444-8444-444444444444';

describe('adaptive-agent spec loading', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-'));
    await mkdir(join(tempDir, 'fixtures'));
    await writeFile(join(tempDir, 'fixtures', 'image.png'), 'image');
    await writeFile(join(tempDir, 'fixtures', 'notes.txt'), 'notes');
    await writeFile(join(tempDir, 'fixtures', 'audio.mp3'), 'audio');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('resolves multimodal asset paths relative to the spec file', async () => {
    const specPath = join(tempDir, 'chat-spec.json');
    await writeFile(
      specPath,
      JSON.stringify({
        mode: 'chat',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'hello' },
              { type: 'image', image: { path: './fixtures/image.png' } },
              { type: 'file', file: { source: { kind: 'path', path: './fixtures/notes.txt' } } },
              { type: 'audio', audio: { source: { kind: 'path', path: './fixtures/audio.mp3' }, format: 'mp3' } },
            ],
          },
        ],
      }),
    );

    const spec = await loadManualTestSpec(specPath);
    expect(spec.mode).toBe('chat');
    if (spec.mode !== 'chat') throw new Error('expected chat spec');
    const content = spec.messages[0]?.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) throw new Error('expected array content');
    expect(content[1]).toEqual({ type: 'image', image: { path: join(tempDir, 'fixtures', 'image.png') } });
    expect(content[2]).toEqual({
      type: 'file',
      file: { source: { kind: 'path', path: join(tempDir, 'fixtures', 'notes.txt') } },
    });
    expect(content[3]).toEqual({
      type: 'audio',
      audio: { source: { kind: 'path', path: join(tempDir, 'fixtures', 'audio.mp3') }, format: 'mp3' },
    });
  });

  it('loads session context selection and scan bounds from run specs', async () => {
    const specPath = join(tempDir, 'context-ref-spec.json');
    await writeFile(specPath, JSON.stringify({
      mode: 'run',
      goal: 'Continue the investigation',
      contextRefs: [{
        kind: 'session',
        id: 'session-1',
        selection: 'earliest',
        maxRuns: 5,
        maxScanRuns: 250,
      }],
    }));

    await expect(loadManualTestSpec(specPath)).resolves.toMatchObject({
      contextRefs: [{
        kind: 'session',
        id: 'session-1',
        selection: 'earliest',
        maxRuns: 5,
        maxScanRuns: 250,
      }],
    });
  });

  it('accepts image URLs in run specs', async () => {
    const specPath = join(tempDir, 'image-url-run-spec.json');
    await writeFile(
      specPath,
      JSON.stringify({
        mode: 'run',
        goal: 'describe',
        images: [{ url: 'https://example.test/diagram.png', detail: 'high' }],
      }),
    );

    const spec = await loadManualTestSpec(specPath);
    expect(spec.mode).toBe('run');
    if (spec.mode !== 'run') throw new Error('expected run spec');
    expect(spec.images).toEqual([{ url: 'https://example.test/diagram.png', detail: 'high' }]);
  });

  it('rejects chat messages that mix array content with legacy images', async () => {
    const specPath = join(tempDir, 'invalid-chat-spec.json');
    await writeFile(
      specPath,
      JSON.stringify({
        mode: 'chat',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hello' }],
            images: [{ path: './fixtures/image.png' }],
          },
        ],
      }),
    );

    await expect(loadManualTestSpec(specPath)).rejects.toThrow('messages[0].images is allowed only when messages[0].content is a string');
  });

  it('rejects run specs that include both images and image content parts', async () => {
    const specPath = join(tempDir, 'invalid-run-spec.json');
    await writeFile(
      specPath,
      JSON.stringify({
        mode: 'run',
        goal: 'summarize',
        images: [{ path: './fixtures/image.png' }],
        contentParts: [{ type: 'image', image: { path: './fixtures/image.png' } }],
      }),
    );

    await expect(loadManualTestSpec(specPath)).rejects.toThrow('Run spec must not include both "images" and image entries in "contentParts"');
  });

  it('warns for provider modality mismatches', async () => {
    const specPath = join(tempDir, 'warn-run-spec.json');
    await writeFile(
      specPath,
      JSON.stringify({
        mode: 'run',
        goal: 'summarize',
        contentParts: [
          { type: 'text', text: 'hello' },
          { type: 'file', file: { source: { kind: 'path', path: './fixtures/notes.txt' } } },
          { type: 'audio', audio: { source: { kind: 'path', path: './fixtures/audio.mp3' }, format: 'mp3' } },
        ],
      }),
    );

    const spec = await loadManualTestSpec(specPath);
    expect(collectProviderWarnings(spec, 'ollama')).toEqual([
      'Provider "ollama" does not declare file input support; this request will likely fail.',
      'Provider "ollama" does not declare audio input support; this request will likely fail.',
    ]);
  });
});

describe('adaptive-agent cli parsing', () => {
  it('derives parser commands and subcommands from canonical CLI metadata', () => {
    expect(ADAPTIVE_AGENT_CLI_COMMANDS).toEqual([
      'run', 'chat', 'spec', 'swarm-run', 'ambient', 'retry', 'inspect', 'memory', 'resume', 'recover', 'continue',
      'interrupt', 'replay', 'eval', 'config', 'agents', 'catalog', 'init', 'doctor', 'update', 'uninstall',
      'agent-create', 'context', 'skill', 'version',
    ]);
    expect(ADAPTIVE_AGENT_POSITIONAL_COMMANDS).toEqual(ADAPTIVE_AGENT_CLI_COMMANDS.filter((command) => command !== 'version'));
    expect(ADAPTIVE_AGENT_CLI_SUBCOMMANDS).toEqual({
      ambient: ['start'],
      eval: ['cases', 'gaia'],
      context: ['create', 'list', 'show', 'delete'],
      memory: ['status', 'search', 'show'],
      skill: ['prepare'],
    });

    for (const command of ADAPTIVE_AGENT_POSITIONAL_COMMANDS) {
      expect(parseCliArgs([command, '--help'])).toMatchObject({ command, help: true, helpTopic: command });
    }
    expect(parseCliArgs(['--version'])).toMatchObject({ command: 'version' });
  });

  it('parses top-level and command-specific help requests', () => {
    expect(parseCliArgs(['--help'])).toMatchObject({ help: true });
    expect(parseCliArgs(['swarm-run', '--help'])).toMatchObject({ help: true, helpTopic: 'swarm-run' });
    expect(parseCliArgs(['--help', 'swarm-run'])).toMatchObject({ help: true, helpTopic: 'swarm-run' });
    expect(parseCliArgs(['help', 'swarm-run'])).toMatchObject({ help: true, helpTopic: 'swarm-run' });
    expect(parseCliArgs(['help', 'ambient'])).toMatchObject({ help: true, helpTopic: 'ambient' });
    expect(parseCliArgs(['help', 'replay'])).toMatchObject({ help: true, helpTopic: 'replay' });
    expect(parseCliArgs(['help', 'context'])).toMatchObject({ help: true, helpTopic: 'context' });
    expect(parseCliArgs(['help', 'skill'])).toMatchObject({ help: true, helpTopic: 'skill' });
  });

  it('parses ambient start requests', () => {
    const parsed = parseCliArgs([
      'ambient',
      'start',
      '--config',
      './ambient.config.json',
      '--runtime',
      'memory',
      '--approval',
      'reject',
      '--clarification',
      'fail',
    ]);

    expect(parsed).toMatchObject({
      command: 'ambient',
      goalArgs: ['start'],
      ambientConfigPath: './ambient.config.json',
      runtimeMode: 'memory',
      approvalMode: 'reject',
      clarificationMode: 'fail',
    });
  });

  it('parses skill preparation requests', () => {
    expect(parseCliArgs(['skill', 'prepare', './skills/custom', '--force', '--output', 'json'])).toMatchObject({
      command: 'skill',
      goalArgs: ['prepare', './skills/custom'],
      force: true,
      output: 'json',
    });
    expect(() => parseCliArgs(['skill', 'prepare'])).toThrow('exactly one skill directory');
    expect(() => parseCliArgs(['skill', 'remove', './skills/custom'])).toThrow('skill requires');
  });

  it('parses common flags', () => {
    const parsed = parseCliArgs([
      '--spec', './tmp/spec.json',
      '--mode', 'chat',
      '--runtime', 'memory',
      '--inference-mode', 'gateway',
      '--tier', 'high',
      '--provider', 'ollama',
      '--model', 'qwen3.5',
      '--approval', 'manual',
      '--clarification', 'fail',
      '--progress',
      '--events',
      '--inspect',
      '--show-lines', '5',
      '--wrap-width', '72',
      '--dry-run',
      '--output', 'json',
    ]);

    expect(parsed).toEqual({
      command: 'spec',
      specPath: './tmp/spec.json',
      goalArgs: [],
      contextRefs: [],
      contextInputs: [],
      contextBundleRefs: [],
      imagePaths: [],
      audioPaths: [],
      fileAttachmentPaths: [],
      orchestrate: false,
      agentCatalogPaths: [],
      workerCatalogPaths: [],
      evalResume: false,
      evalFailFast: false,
      evalSwarm: 1,
      evalOffset: 0,
      recoveryStrategy: 'auto',
      minimal: false,
      bundles: [],
      installAgents: [],
      installSkills: [],
      installManifests: [],
      mode: 'chat',
      runtimeMode: 'memory',
      inferenceMode: 'gateway',
      inferenceTier: 'high',
      provider: 'ollama',
      model: 'qwen3.5',
      approvalMode: 'manual',
      clarificationMode: 'fail',
      yes: false,
      force: false,
      network: false,
      providerCheck: false,
      strict: false,
      updateCheck: false,
      updateChannel: 'stable',
      progress: true,
      events: true,
      inspect: true,
      showLines: 5,
      wrapWidth: 72,
      dryRun: true,
      output: 'json',
      help: false,
    });
  });

  it('limits task preparation overrides to run requests', () => {
    expect(parseCliArgs(['run', '--enhance', 'auto', 'review the auth code'])).toMatchObject({
      command: 'run',
      enhanceMode: 'auto',
    });
    expect(() => parseCliArgs(['chat', '--enhance', 'auto', 'hello'])).toThrow('--enhance is supported for run requests only');
  });

  it('parses one reusable task preparation only for run requests', () => {
    expect(parseCliArgs([
      'run',
      '--from-preparation', RUN_REF_ID,
    ])).toMatchObject({
      command: 'run',
      fromPreparationRunId: RUN_REF_ID,
    });
    expect(() => parseCliArgs(['run', '--from-preparation', RUN_REF_ID, '--from-preparation', BEFORE_RUN_ID, 'hello']))
      .toThrow('--from-preparation may only be specified once');
    expect(() => parseCliArgs(['run', '--from-preparation', RUN_REF_ID, 'review the auth code']))
      .toThrow('--from-preparation supplies the original goal');
    expect(() => parseCliArgs(['chat', '--from-preparation', RUN_REF_ID, 'hello']))
      .toThrow('--from-preparation is supported for run requests only');
    expect(() => parseCliArgs(['run', '--enhance', 'auto', '--from-preparation', RUN_REF_ID, 'hello']))
      .toThrow('--from-preparation cannot be combined with --enhance');
  });

  it('parses explicit context refs and rejects ambiguous shorthand', () => {
    expect(parseCliArgs(['run', '--context-ref', `run:${RUN_REF_ID}`, '--context-ref', 'session:session-456', 'summarize'])).toMatchObject({
      command: 'run',
      goalArgs: ['summarize'],
      contextRefs: [
        { kind: 'run', id: RUN_REF_ID },
        { kind: 'session', id: 'session-456' },
      ],
    });
    expect(() => parseCliArgs(['run', '--context-ref', '@run-123', 'summarize'])).toThrow('shorthand @id is not supported yet');
    expect(() => parseCliArgs(['chat', '--context-ref', 'run:c453e5947-6e7e-4cde-a488-cb133288e29c', 'summarize'])).toThrow(
      '--context-ref run ref id must be a valid UUID',
    );
    expect(() => parseCliArgs(['run', '--orchestrate', '--context-ref', `run:${RUN_REF_ID}`, 'summarize'])).toThrow(
      '--context-ref is not supported with --orchestrate',
    );
    expect(() => parseCliArgs(['inspect', '--context-ref', `run:${RUN_REF_ID}`, 'run-456'])).toThrow(
      '--context-ref is supported for direct run and chat requests only',
    );
  });

  it('parses named context bundle management and ordered expansion inputs', () => {
    expect(parseCliArgs([
      'context',
      'create',
      'migration-research',
      '--description',
      'Migration evidence',
      '--ref',
      `run:${RUN_REF_ID}`,
      '--ref',
      'session:session-456',
    ])).toMatchObject({
      command: 'context',
      goalArgs: ['create', 'migration-research'],
      contextBundleDescription: 'Migration evidence',
      contextBundleRefs: [
        { kind: 'run', id: RUN_REF_ID },
        { kind: 'session', id: 'session-456' },
      ],
    });

    expect(parseCliArgs([
      'run',
      '--context-ref', `run:${BEFORE_RUN_ID}`,
      '--context-bundle', 'migration-research',
      '--context-ref', `run:${AFTER_RUN_ID}`,
      'draft',
    ])).toMatchObject({
      contextInputs: [
        { kind: 'ref', ref: { kind: 'run', id: BEFORE_RUN_ID } },
        { kind: 'bundle', name: 'migration-research' },
        { kind: 'ref', ref: { kind: 'run', id: AFTER_RUN_ID } },
      ],
    });

    expect(() => parseCliArgs(['context', 'create', 'empty'])).toThrow('at least one --ref');
    expect(() => parseCliArgs(['context', 'show'])).toThrow('requires exactly one bundle name');
    expect(() => parseCliArgs(['run', '--ref', `run:${RUN_REF_ID}`, 'draft'])).toThrow('context create only');
    expect(() => parseCliArgs(['run', '--orchestrate', '--context-bundle', 'migration-research', 'draft'])).toThrow(
      '--context-bundle is not supported with --orchestrate',
    );
  });

  it('preserves context refs in every interactive chat request spec', () => {
    const contextRefs = [{ kind: 'run' as const, id: RUN_REF_ID }];
    const messages = [{ role: 'user' as const, content: 'Continue' }];

    expect(buildInteractiveChatSpec(messages, contextRefs)).toEqual({
      mode: 'chat',
      messages,
      contextRefs,
    });
  });

  it('prints concise top-level help and focused command help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(main(['--help'])).resolves.toBe(0);
      const topLevelHelp = String(log.mock.calls.at(-1)?.[0]);
      expect(topLevelHelp).toContain('Common commands:');
      expect(topLevelHelp).toContain('More help:');
      expect(topLevelHelp).not.toContain('Swarm-run options:');

      await expect(main(['swarm-run', '--help'])).resolves.toBe(0);
      const swarmHelp = String(log.mock.calls.at(-1)?.[0]);
      expect(swarmHelp).toContain('adaptive-agent swarm-run');
      expect(swarmHelp).toContain('Required:');
      expect(swarmHelp).toContain('Swarm-run options:');
      expect(swarmHelp).not.toContain('Init options:');

      await expect(main(['ambient', '--help'])).resolves.toBe(0);
      const ambientHelp = String(log.mock.calls.at(-1)?.[0]);
      expect(ambientHelp).toContain('adaptive-agent ambient');
      expect(ambientHelp).toContain('Filesystem trigger layout:');
      expect(ambientHelp).toContain('--config <path>');

      await expect(main(['context', '--help'])).resolves.toBe(0);
      const contextHelp = String(log.mock.calls.at(-1)?.[0]);
      expect(contextHelp).toContain('adaptive-agent context');
      expect(contextHelp).toContain('context create <name>');
      expect(contextHelp).toContain('.adaptiveAgent/context-bundles');
    } finally {
      log.mockRestore();
    }
  });

  it('parses run subcommand prompt and attachments', () => {
    const parsed = parseCliArgs([
      'run',
      '--image', './chart.png',
      '--audio', './call.mp3',
      '--file-attachment', './notes.pdf',
      '--orchestrate',
      '--catalog', './vision-agent.json',
      '--input-json', '{"level":2}',
      'answer',
      'this',
    ]);

    expect(parsed).toMatchObject({
      command: 'run',
      specPath: '',
      goalArgs: ['answer', 'this'],
      imagePaths: ['./chart.png'],
      audioPaths: ['./call.mp3'],
      fileAttachmentPaths: ['./notes.pdf'],
      orchestrate: true,
      agentCatalogPaths: ['./vision-agent.json'],
      inputJson: { level: 2 },
      progress: false,
      events: false,
      inspect: false,
      dryRun: false,
      output: 'pretty',
      help: false,
    });
  });

  it('preserves image URL arguments for inline runs', () => {
    const parsed = parseCliArgs([
      'run',
      '--image', 'https://example.test/chart.png',
      'answer',
      'this',
    ]);

    expect(parsed).toMatchObject({
      command: 'run',
      imagePaths: ['https://example.test/chart.png'],
      goalArgs: ['answer', 'this'],
    });
  });

  it('parses catalog command flags', () => {
    expect(parseCliArgs(['catalog', '--agent', 'reviewer', '--output', 'json'])).toMatchObject({
      command: 'catalog',
      agentConfigPath: 'reviewer',
      output: 'json',
    });
  });

  it('parses agent discovery command flags', () => {
    expect(parseCliArgs(['agents', '--settings', './settings.json', '--output', 'json'])).toMatchObject({
      command: 'agents',
      settingsConfigPath: './settings.json',
      output: 'json',
    });
  });

  it('parses single-run recovery and inspection commands', () => {
    expect(parseCliArgs(['inspect', 'run-1'])).toMatchObject({
      command: 'inspect',
      goalArgs: ['run-1'],
    });
    expect(parseCliArgs(['resume', '--run-id', 'run-1', '--progress'])).toMatchObject({
      command: 'resume',
      runId: 'run-1',
      progress: true,
    });
    expect(parseCliArgs(['recover', 'run-1', '--strategy', 'continue', '--dry-run'])).toMatchObject({
      command: 'recover',
      goalArgs: ['run-1'],
      recoveryStrategy: 'continue',
      dryRun: true,
    });
    expect(parseCliArgs(['continue', '--run-id', 'run-1', '--progress', '--dry-run'])).toMatchObject({
      command: 'continue',
      runId: 'run-1',
      progress: true,
      dryRun: true,
    });
    expect(parseCliArgs(['interrupt', 'run-1', '--output', 'json'])).toMatchObject({
      command: 'interrupt',
      goalArgs: ['run-1'],
      output: 'json',
    });
    expect(parseCliArgs(['replay', '--run-id', 'run-1'])).toMatchObject({
      command: 'replay',
      runId: 'run-1',
    });
    expect(() => parseCliArgs(['inspect'])).toThrow('inspect requires --run-id <runId> or exactly one positional <runId>');
    expect(() => parseCliArgs(['resume', '--run-id', 'run-1', 'run-2'])).toThrow('resume accepts --run-id <runId> or one positional <runId>, but not both');
    expect(() => parseCliArgs(['continue'])).toThrow('continue requires --run-id <runId> or exactly one positional <runId>');
  });

  it('parses eval cases benchmark flags', () => {
    const parsed = parseCliArgs([
      'eval', 'cases',
      '--input', './cases.jsonl',
      '--out', './results.jsonl',
      '--artifacts', './artifacts',
      '--resume',
      '--fail-fast',
      '--swarm', '3',
      '--limit', '5',
      '--offset', '2',
      '--ids', 'a,b',
      '--type', 'image',
      '--output', 'jsonl',
    ]);

    expect(parsed).toMatchObject({
      command: 'eval',
      evalDataset: 'cases',
      evalInputPath: './cases.jsonl',
      evalOutputPath: './results.jsonl',
      evalArtifactsDir: './artifacts',
      evalResume: true,
      evalFailFast: true,
      evalSwarm: 3,
      evalLimit: 5,
      evalOffset: 2,
      evalIds: ['a', 'b'],
      evalType: 'image',
      output: 'jsonl',
    });
  });

  it('parses eval gaia benchmark flags', () => {
    const parsed = parseCliArgs([
      'eval', 'gaia',
      '--input', './gaia.jsonl',
      '--files-dir', './files',
      '--out', './results.jsonl',
      '--level', '1',
      '--split', 'validation',
    ]);

    expect(parsed).toMatchObject({
      command: 'eval',
      evalDataset: 'gaia',
      evalInputPath: './gaia.jsonl',
      evalFilesDir: './files',
      evalOutputPath: './results.jsonl',
      evalLevel: '1',
      evalSplit: 'validation',
    });
  });

  it('allows eval dry-run without an output path', () => {
    expect(parseCliArgs(['eval', 'cases', '--input', './cases.jsonl', '--dry-run'])).toMatchObject({
      command: 'eval',
      evalDataset: 'cases',
      evalInputPath: './cases.jsonl',
      dryRun: true,
    });
    expect(parseCliArgs(['eval', 'gaia', '--input', './gaia.jsonl', '--dry-run'])).toMatchObject({
      command: 'eval',
      evalDataset: 'gaia',
      evalInputPath: './gaia.jsonl',
      dryRun: true,
    });
  });

  it('parses swarm-run flags without overloading eval --swarm', () => {
    const parsed = parseCliArgs([
      'swarm-run',
      '--agent', './coordinator.json',
      '--worker-catalog', './market.json,./pricing.json',
      '--quality-agent', './quality.json',
      '--synthesizer-agent', './synth.json',
      '--max-workers', '3',
      '--session-id', 'session-1',
      'build',
      'strategy',
    ]);

    expect(parsed).toMatchObject({
      command: 'swarm-run',
      agentConfigPath: './coordinator.json',
      workerCatalogPaths: ['./market.json', './pricing.json'],
      qualityAgentPath: './quality.json',
      synthesizerAgentPath: './synth.json',
      maxWorkers: 3,
      sessionId: 'session-1',
      goalArgs: ['build', 'strategy'],
    });
  });

  it('rejects swarm-run without an explicit worker catalog or with ambiguous task input', () => {
    expect(() => parseCliArgs(['swarm-run', '--agent', './coordinator.json', 'task'])).toThrow('requires --worker-catalog');
    expect(() => parseCliArgs([
      'swarm-run',
      '--agent', './coordinator.json',
      '--worker-catalog', './worker.json',
      '--file', './task.txt',
      'task',
    ])).toThrow('not both');
  });

  it('rejects --swarm outside eval', () => {
    expect(() => parseCliArgs(['run', '--swarm', '2', 'hello'])).toThrow('--swarm is supported for eval requests');
  });

  it('parses install workflow commands', () => {
    expect(parseCliArgs(['--version'])).toMatchObject({ command: 'version', output: 'pretty' });
    expect(parseCliArgs(['--version', '--output', 'json'])).toMatchObject({ command: 'version', output: 'json' });
    expect(parseCliArgs([
      'init',
      '--provider', 'mesh',
      '--model', 'qwen/qwen3.5-27b',
      '--profile', 'coding',
      '--api-key-env', 'MESH_API_KEY',
      '--bundle', 'coding',
      '--install-agent', './agents/reviewer.json',
      '--install-skill', './skills/researcher',
      '--install-manifest', './adaptive-agent.install.json',
      '--yes',
      '--force',
    ])).toMatchObject({
      command: 'init',
      provider: 'mesh',
      model: 'qwen/qwen3.5-27b',
      profile: 'coding',
      apiKeyEnv: 'MESH_API_KEY',
      bundles: ['coding'],
      installAgents: ['./agents/reviewer.json'],
      installSkills: ['./skills/researcher'],
      installManifests: ['./adaptive-agent.install.json'],
      yes: true,
      force: true,
    });
    expect(parseCliArgs(['init', '--minimal'])).toMatchObject({ command: 'init', minimal: true });
    expect(() => parseCliArgs(['init', '--minimal', '--bundle', 'coding'])).toThrow('not both');
    expect(parseCliArgs(['doctor', '--network', '--provider-check', '--strict'])).toMatchObject({
      command: 'doctor',
      network: true,
      providerCheck: true,
      strict: true,
    });
    expect(parseCliArgs(['update', '--check', '--version', '0.2.0', '--channel', 'preview', '--repo', 'owner/repo', '--base-url', 'https://example.test/releases/{tag}'])).toMatchObject({
      command: 'update',
      updateCheck: true,
      updateVersion: '0.2.0',
      updateChannel: 'preview',
      updateRepo: 'owner/repo',
      updateBaseUrl: 'https://example.test/releases/{tag}',
    });
    expect(parseCliArgs(['uninstall', '--dry-run', '--output', 'json'])).toMatchObject({
      command: 'uninstall',
      dryRun: true,
      output: 'json',
    });
  });

  it('honors JSON output for the version command', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(main(['--version', '--output', 'json'])).resolves.toBe(0);

      const output = String(log.mock.calls[0]?.[0]);
      expect(JSON.parse(output)).toMatchObject({
        name: 'adaptive-agent',
        version: expect.any(String),
        target: expect.any(String),
        repository: expect.any(String),
      });
      expect(output).toContain('\n  "version":');
    } finally {
      log.mockRestore();
    }
  });

  it('returns success for init when bundled defaults already exist', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-init-'));
    const homeDir = join(tempDir, 'home');
    const originalHome = process.env.ADAPTIVE_AGENT_HOME;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      process.env.ADAPTIVE_AGENT_HOME = homeDir;
      await main(['init', '--yes', '--cwd', tempDir]);
      log.mockClear();

      const exitCode = await main(['init', '--yes', '--cwd', tempDir]);
      const rendered = String(log.mock.calls[0]?.[0]);

      expect(exitCode).toBe(0);
      expect(rendered).toContain('Installed bundled assets: core');
      expect(rendered).toContain('agents/default-agent.json');
      expect(rendered).toContain('-- exists');
    } finally {
      log.mockRestore();
      if (originalHome === undefined) {
        delete process.env.ADAPTIVE_AGENT_HOME;
      } else {
        process.env.ADAPTIVE_AGENT_HOME = originalHome;
      }
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('parses agent-create flags and description text', () => {
    expect(parseCliArgs([
      'agent-create',
      '--generator-agent', 'default-agent',
      '--id', 'api-reviewer',
      '--provider', 'openrouter',
      '--model', 'openai/gpt-5-mini',
      '--yes',
      'Create',
      'an',
      'API',
      'reviewer',
    ])).toMatchObject({
      command: 'agent-create',
      generatorAgentPath: 'default-agent',
      agentCreateId: 'api-reviewer',
      provider: 'openrouter',
      model: 'openai/gpt-5-mini',
      yes: true,
      goalArgs: ['Create', 'an', 'API', 'reviewer'],
    });
  });

  it('rejects ambiguous agent-create inputs and --agent alias', () => {
    expect(() => parseCliArgs(['agent-create', '--file', './brief.md', 'description'])).toThrow('not both');
    expect(() => parseCliArgs(['agent-create', '--agent', 'default-agent', 'description'])).toThrow('uses --generator-agent');
    expect(() => parseCliArgs(['run', '--generator-agent', 'default-agent', 'hello'])).toThrow('--generator-agent is supported for agent-create');
  });
});

describe('adaptive-agent context bundle command', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-context-'));
    await writeAgentConfig(join(tempDir, 'agent.json'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('manages bundles and exposes exact expansion audit data in dry-run JSON', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(main([
        'context', 'create', 'migration-research',
        '--description', 'Display-only migration notes',
        '--ref', `run:${BUNDLE_RUN_ID}`,
        '--ref', 'session:bundle-session',
        '--cwd', tempDir,
        '--output', 'json',
      ])).resolves.toBe(0);
      const created = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        status: string;
        bundle: { name: string; digest: string; path: string };
      };
      expect(created.status).toBe('created');
      expect(created.bundle.name).toBe('migration-research');
      expect(created.bundle.digest).toMatch(/^[a-f0-9]{64}$/);

      log.mockClear();
      await expect(main(['context', 'list', '--cwd', tempDir, '--output', 'json'])).resolves.toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        bundles: [{ name: 'migration-research', digest: created.bundle.digest }],
      });

      log.mockClear();
      await expect(main([
        'run',
        '--context-ref', `run:${BEFORE_RUN_ID}`,
        '--context-bundle', 'migration-research',
        '--context-ref', `run:${AFTER_RUN_ID}`,
        '--cwd', tempDir,
        '--dry-run',
        '--output', 'json',
        'Draft the migration plan',
      ])).resolves.toBe(0);
      const dryRun = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        cli: { contextBundles: string[] };
        request: {
          contextRefs: Array<{ kind: string; id: string }>;
          metadata: { contextBundles: Array<{ name: string; scope: string; digest: string; expandedRefs: Array<{ kind: string; id: string }> }> };
        };
      };
      expect(dryRun.cli.contextBundles).toEqual(['migration-research']);
      expect(dryRun.request.contextRefs).toEqual([
        { kind: 'run', id: BEFORE_RUN_ID },
        { kind: 'run', id: BUNDLE_RUN_ID },
        { kind: 'session', id: 'bundle-session' },
        { kind: 'run', id: AFTER_RUN_ID },
      ]);
      expect(dryRun.request.metadata.contextBundles).toEqual([{
        name: 'migration-research',
        scope: 'project',
        digest: created.bundle.digest,
        expandedRefs: [
          { kind: 'run', id: BUNDLE_RUN_ID },
          { kind: 'session', id: 'bundle-session' },
        ],
      }]);
      expect(JSON.stringify(dryRun.request)).not.toContain('Display-only migration notes');

      log.mockClear();
      await expect(main(['context', 'delete', 'migration-research', '--cwd', tempDir, '--dry-run', '--output', 'json'])).resolves.toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ action: 'delete', dryRun: true });
      await expect(main(['context', 'show', 'migration-research', '--cwd', tempDir, '--output', 'json'])).resolves.toBe(0);

      log.mockClear();
      await expect(main(['context', 'delete', 'migration-research', '--cwd', tempDir, '--output', 'json'])).resolves.toBe(0);
      await expect(main(['context', 'list', '--cwd', tempDir, '--output', 'json'])).resolves.toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ bundles: [] });
    } finally {
      log.mockRestore();
    }
  });

  it('rejects unknown bundle names before preparing an agent request', async () => {
    await expect(main([
      'run', '--context-bundle', 'missing', '--cwd', tempDir, '--dry-run', 'Draft',
    ])).rejects.toThrow('Unknown project context bundle');
  });
});

describe('adaptive-agent catalog command', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-catalog-'));
    await mkdir(join(tempDir, 'agents'), { recursive: true });
    await mkdir(join(tempDir, 'skills', 'researcher'), { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function writeCatalogFixtures(): Promise<void> {
    await writeFile(
      join(tempDir, 'agent.json'),
      JSON.stringify({
        id: 'agent',
        name: 'Agent',
        invocationModes: ['chat', 'run'],
        defaultInvocationMode: 'run',
        model: { provider: 'ollama', model: 'qwen3.5' },
        tools: ['read_file'],
        delegates: ['researcher'],
      }),
    );
    await writeFile(
      join(tempDir, 'agents', 'reviewer.json'),
      JSON.stringify({
        id: 'reviewer',
        name: 'Reviewer',
        description: 'Reviews source changes.',
        invocationModes: ['run'],
        defaultInvocationMode: 'run',
        model: { provider: 'ollama', model: 'qwen3.5' },
        tools: ['read_file', 'web_search'],
        capabilities: { modalitiesSupported: ['text'], subjectsPreferred: ['code review'] },
      }),
    );
    await writeFile(
      join(tempDir, 'agent.settings.json'),
      JSON.stringify({
        agents: { dirs: ['./agents'] },
        skills: { dirs: ['./skills'] },
        runtime: { mode: 'memory' },
      }),
    );
    await writeFile(
      join(tempDir, 'skills', 'researcher', 'SKILL.md'),
      [
        '---',
        'name: researcher',
        'description: Research facts from local files.',
        'allowedTools:',
        '  - read_file',
        'triggers:',
        '  - research',
        '---',
        'Use local files to research focused questions.',
      ].join('\n'),
    );
  }

  it('lists agents, registered tools, and delegate skills as json', async () => {
    await writeCatalogFixtures();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['catalog', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        agents: Array<{ id: string; active: boolean }>;
        tools: Array<{ name: string; configured: boolean; requiresApproval: boolean; inputFields: string[] }>;
        delegates: Array<{ name: string; configured: boolean; allowedTools: string[]; triggers?: string[] }>;
      };

      expect(exitCode).toBe(0);
      expect(output.agents).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'agent', active: true }),
        expect.objectContaining({ id: 'reviewer', active: false }),
      ]));
      expect(output.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'read_file', configured: true, requiresApproval: false, inputFields: expect.arrayContaining(['path']) }),
        expect.objectContaining({ name: 'write_file', configured: false, requiresApproval: true }),
      ]));
      expect(output.delegates).toEqual([
        expect.objectContaining({ name: 'researcher', configured: true, allowedTools: ['read_file'], triggers: ['research'] }),
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('prints exact safe selection descriptors without loading catalog modules', async () => {
    await writeCatalogFixtures();
    await writeFile(join(tempDir, 'agent.json'), JSON.stringify({
      id: 'agent',
      name: 'Agent',
      invocationModes: ['run'],
      defaultInvocationMode: 'run',
      model: { provider: 'ollama', model: 'qwen3.5', apiKey: 'must-not-leak' },
      tools: ['not-registered'],
      systemInstructions: 'private instructions',
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['agents', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, any>;

      expect(exitCode).toBe(0);
      expect(output.command).toBe('agents');
      expect(output.currentAgent).toMatchObject({
        id: 'agent',
        configPath: join(tempDir, 'agent.json'),
        validationState: 'valid',
      });
      expect(output.currentAgent.configurationFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(output)).not.toContain('must-not-leak');
      expect(JSON.stringify(output)).not.toContain('private instructions');
    } finally {
      log.mockRestore();
    }
  });

  it('renders agents, tools, and delegate skills with markdown for pretty output', async () => {
    await writeCatalogFixtures();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['catalog', '--cwd', tempDir]);
      const rendered = stripAnsi(String(log.mock.calls[0]?.[0]));

      expect(exitCode).toBe(0);
      expect(rendered).toContain('Agent Catalog');
      expect(rendered).toContain('Active Agent');
      expect(rendered).toContain('Agents (2)');
      expect(rendered).toContain('agent');
      expect(rendered).toContain('active');
      expect(rendered).toContain('Tools');
      expect(rendered).toContain('read_file');
      expect(rendered).toContain('configured');
      expect(rendered).toContain('approval: not required');
      expect(rendered).toContain('Delegate Skills (1)');
      expect(rendered).toContain('researcher');
      expect(rendered).toContain('allowedTools:');
      expect(rendered).not.toContain('catalog:\n');
    } finally {
      log.mockRestore();
    }
  });
});

describe('adaptive-agent config command', () => {
  let tempDir: string;
  let originalWebSearchProvider: string | undefined;
  let originalWebReadPageProvider: string | undefined;
  let originalBraveApiKey: string | undefined;
  let originalSerperApiKey: string | undefined;
  let originalParallelApiKey: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-config-'));
    originalWebSearchProvider = process.env.WEB_SEARCH_PROVIDER;
    originalWebReadPageProvider = process.env.WEB_READ_PAGE_PROVIDER;
    originalBraveApiKey = process.env.BRAVE_SEARCH_API_KEY;
    originalSerperApiKey = process.env.SERPER_API_KEY;
    originalParallelApiKey = process.env.PARALLEL_API_KEY;
    delete process.env.WEB_SEARCH_PROVIDER;
    delete process.env.WEB_READ_PAGE_PROVIDER;
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.SERPER_API_KEY;
    delete process.env.PARALLEL_API_KEY;
    await writeAgentConfig(join(tempDir, 'agent.json'));
  });

  afterEach(async () => {
    if (originalWebSearchProvider === undefined) {
      delete process.env.WEB_SEARCH_PROVIDER;
    } else {
      process.env.WEB_SEARCH_PROVIDER = originalWebSearchProvider;
    }
    if (originalWebReadPageProvider === undefined) {
      delete process.env.WEB_READ_PAGE_PROVIDER;
    } else {
      process.env.WEB_READ_PAGE_PROVIDER = originalWebReadPageProvider;
    }
    if (originalBraveApiKey === undefined) {
      delete process.env.BRAVE_SEARCH_API_KEY;
    } else {
      process.env.BRAVE_SEARCH_API_KEY = originalBraveApiKey;
    }
    if (originalSerperApiKey === undefined) {
      delete process.env.SERPER_API_KEY;
    } else {
      process.env.SERPER_API_KEY = originalSerperApiKey;
    }
    if (originalParallelApiKey === undefined) {
      delete process.env.PARALLEL_API_KEY;
    } else {
      process.env.PARALLEL_API_KEY = originalParallelApiKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  it('prints the resolved web search provider in pretty output', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['config', '--cwd', tempDir]);
      const rendered = log.mock.calls.map((call) => String(call[0])).join('\n');

      expect(exitCode).toBe(0);
      expect(rendered).toContain('model: ollama/qwen3.5');
      expect(rendered).toContain('webSearchProvider: duckduckgo');
      expect(rendered).toContain('readWebPageProvider: direct');
    } finally {
      log.mockRestore();
    }
  });

  it('reports the API-backed web search provider when it will be used', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'brave';
    process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['config', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { webSearch?: { provider?: string }; readWebPage?: { provider?: string } };

      expect(exitCode).toBe(0);
      expect(output.webSearch?.provider).toBe('brave');
      expect(output.readWebPage?.provider).toBe('direct');
    } finally {
      log.mockRestore();
    }
  });

  it('reports Parallel providers when configured independently', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'parallel';
    process.env.WEB_READ_PAGE_PROVIDER = 'parallel';
    process.env.PARALLEL_API_KEY = 'parallel-key';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['config', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { webSearch?: { provider?: string }; readWebPage?: { provider?: string } };

      expect(exitCode).toBe(0);
      expect(output.webSearch?.provider).toBe('parallel');
      expect(output.readWebPage?.provider).toBe('parallel');
    } finally {
      log.mockRestore();
    }
  });

  it('falls back when Parallel providers are configured without an API key', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'parallel';
    process.env.WEB_READ_PAGE_PROVIDER = 'parallel';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['config', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { webSearch?: { provider?: string }; readWebPage?: { provider?: string } };

      expect(exitCode).toBe(0);
      expect(output.webSearch?.provider).toBe('duckduckgo');
      expect(output.readWebPage?.provider).toBe('direct');
    } finally {
      log.mockRestore();
    }
  });

  it('prints the resolved web search provider in pretty dry-run output', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['run', '--dry-run', '--cwd', tempDir, 'hello']);
      const rendered = stripAnsi(log.mock.calls.map((call) => String(call[0])).join('\n'));

      expect(exitCode).toBe(0);
      expect(rendered).toContain('webSearchProvider');
      expect(rendered).toContain('duckduckgo');
      expect(rendered).toContain('readWebPageProvider');
      expect(rendered).toContain('direct');
    } finally {
      log.mockRestore();
    }
  });

  it('reports the resolved web search provider in json dry-run output', async () => {
    process.env.WEB_SEARCH_PROVIDER = 'brave';
    process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['run', '--dry-run', '--cwd', tempDir, '--output', 'json', 'hello']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { webSearch?: { provider?: string }; readWebPage?: { provider?: string } };

      expect(exitCode).toBe(0);
      expect(output.webSearch?.provider).toBe('brave');
      expect(output.readWebPage?.provider).toBe('direct');
    } finally {
      log.mockRestore();
    }
  });
});

describe('adaptive-agent TypeSafe profile selection', () => {
  let tempDir: string;
  let originalApiKey: string | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-typesafe-selection-'));
    originalApiKey = process.env.TEST_TYPESAFE_API_KEY;
    process.env.TEST_TYPESAFE_API_KEY = 'test-typesafe-key';
    await mkdir(join(tempDir, 'agents'));
    await writeAgentConfig(join(tempDir, 'agent.json'));
    await writeFile(join(tempDir, 'agents', 'researcher.json'), JSON.stringify({
      id: 'researcher',
      name: 'Researcher',
      description: 'Researches current external information.',
      invocationModes: ['run'],
      defaultInvocationMode: 'run',
      model: { provider: 'ollama', model: 'qwen3.5' },
      tools: [],
      capabilities: { modalitiesSupported: ['text'] },
    }));
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({
      runtime: { mode: 'memory' },
      agent: { mode: 'auto', configPath: './agent.json' },
      agents: { dirs: ['./agents'] },
      agentSelection: {
        engine: 'typesafe',
        typesafe: {
          model: 'jev-1.13.0',
          apiKeyEnv: 'TEST_TYPESAFE_API_KEY',
          policy: {
            minimumConfidence: 0.7,
            minimumRelevance: 0.7,
            relevance: { instructions: 'Settings-only relevance question.' },
            selection: { instructions: 'Settings-only selection question.' },
          },
        },
      },
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (originalApiKey === undefined) delete process.env.TEST_TYPESAFE_API_KEY;
    else process.env.TEST_TYPESAFE_API_KEY = originalApiKey;
    await rm(tempDir, { recursive: true, force: true });
  });

  it('routes a dry-run through JEV and records confidence metadata', async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
      expect(body.questions.candidate_0_relevant).toMatchObject({
        instructions: { question: 'Settings-only relevance question.' }, criteria: null,
      });
      expect(body.questions.selection).toMatchObject({ instructions: 'Settings-only selection question.' });
      const relevanceAnswers = Object.fromEntries(
        Object.keys(body.questions)
          .filter((key) => key.endsWith('_relevant'))
          .map((key) => [key, { type: 'noul', noul: 0.94 }]),
      );
      return new Response(JSON.stringify({
        model: 'jev-1.13.0',
        answers: {
          ...relevanceAnswers,
          selection: {
            type: 'choice',
            choice: 'researcher',
            confidence: 0.91,
            probabilities: { agent: 0.09, researcher: 0.91 },
          },
        },
        usage: { input_tokens: 100, output_tokens: 10 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'run', '--dry-run', '--cwd', tempDir, '--output', 'json',
        'Research the latest browser automation APIs.',
      ]);
      const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        request?: { metadata?: { agentSelection?: Record<string, unknown> } };
      };

      expect(exitCode).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(output.request?.metadata?.agentSelection).toMatchObject({
        mode: 'auto',
        selectedAgentId: 'researcher',
        selectionAgentId: 'typesafe:jev-1.13.0',
        selectionModel: 'jev-1.13.0',
        confidence: 0.91,
        relevance: 0.94,
        policy: { source: 'inline', hash: createHash('sha256').update(
          '{"minimumConfidence":0.7,"minimumRelevance":0.7,"relevance":{"instructions":"Settings-only relevance question."},"selection":{"instructions":"Settings-only selection question."}}',
        ).digest('hex') },
      });
    } finally {
      log.mockRestore();
    }
  });

  it('records TypeSafe selection usage and rates on the executed run, separate from model usage', async () => {
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions?: Record<string, unknown> };
      return body.questions
        ? typeSafeSelectionResponse('researcher')(input, init)
        : openAiStreamResponse('research complete');
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'run', '--cwd', tempDir, '--runtime', 'memory', '--inspect', '--output', 'json',
        'Research browser automation APIs.',
      ]);
      const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        result: { status: string };
        inspection: { run: { metadata: { agentSelection: Record<string, unknown> }; usage: Record<string, unknown> } };
      };

      expect(exitCode).toBe(0);
      expect(output.result.status).toBe('success');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(output.inspection.run.metadata.agentSelection).toMatchObject({
        selectedAgentId: 'researcher',
        selectionAgentId: 'typesafe:jev-1.13.0',
        typesafe: {
          usage: { inputTokens: 100, outputTokens: 10 },
          inputRatePerMillionTokens: 0,
          outputRatePerMillionTokens: 0,
        },
      });
      expect(output.inspection.run.metadata.agentSelection).not.toHaveProperty('usage');
      expect(output.inspection.run.usage).not.toEqual({ inputTokens: 100, outputTokens: 10 });
    } finally {
      log.mockRestore();
    }
  });

  it('keeps the invocation workspace for an auto-selected external profile without a workspace override', async () => {
    const externalCatalog = await mkdtemp(join(tmpdir(), 'adaptive-agent-external-catalog-'));
    await writeFile(join(tempDir, 'face.jpeg'), 'image bytes');
    await writeFile(join(externalCatalog, 'vision.json'), JSON.stringify({
      id: 'vision',
      name: 'Vision',
      description: 'Reviews images.',
      invocationModes: ['run'],
      defaultInvocationMode: 'run',
      model: { provider: 'ollama', model: 'qwen3.5' },
      tools: [],
      capabilities: { modalitiesSupported: ['text', 'image'] },
    }));
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({
      runtime: { mode: 'memory' },
      agent: { mode: 'auto', configPath: './agent.json' },
      agents: { dirs: [externalCatalog] },
      agentSelection: {
        engine: 'typesafe',
        typesafe: {
          model: 'jev-1.13.0',
          apiKeyEnv: 'TEST_TYPESAFE_API_KEY',
          policy: { minimumConfidence: 0.7, minimumRelevance: 0.7 },
        },
      },
    }));
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions?: Record<string, unknown> };
      if (body.questions) return typeSafeSelectionResponse('vision')(input, init);
      return openAiStreamResponse('image accepted');
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'run', '--cwd', tempDir, '--runtime', 'memory', '--output', 'json', '--image', './face.jpeg',
        'Review this image.',
      ]);
      const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        resolvedConfig: { workspaceRoot: string; agentId: string };
        result: { status: string; output: string };
      };

      expect(exitCode).toBe(0);
      expect(output.resolvedConfig).toMatchObject({ workspaceRoot: await realpath(tempDir), agentId: 'vision' });
      expect(output.result).toMatchObject({ status: 'success', output: 'image accepted' });
    } finally {
      log.mockRestore();
      await rm(externalCatalog, { recursive: true, force: true });
    }
  });

  it('authorizes an explicit absolute image when the selected profile has an external workspace', async () => {
    const externalCatalog = await mkdtemp(join(tmpdir(), 'adaptive-agent-external-catalog-'));
    const selectedWorkspace = await mkdtemp(join(tmpdir(), 'adaptive-agent-selected-workspace-'));
    const externalAttachments = await mkdtemp(join(tmpdir(), 'adaptive-agent-external-attachments-'));
    const imagePath = join(externalAttachments, 'face.jpeg');
    await writeFile(imagePath, 'image bytes');
    await writeFile(join(externalCatalog, 'vision.json'), JSON.stringify({
      id: 'vision',
      name: 'Vision',
      description: 'Reviews images.',
      invocationModes: ['run'],
      defaultInvocationMode: 'run',
      workspaceRoot: selectedWorkspace,
      model: { provider: 'ollama', model: 'qwen3.5', baseUrl: 'http://ollama.test/v1' },
      tools: [],
      capabilities: { modalitiesSupported: ['text', 'image'] },
    }));
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({
      runtime: { mode: 'memory' },
      agent: { mode: 'auto', configPath: './agent.json' },
      agents: { dirs: [externalCatalog] },
      agentSelection: {
        engine: 'typesafe',
        typesafe: {
          model: 'jev-1.13.0',
          apiKeyEnv: 'TEST_TYPESAFE_API_KEY',
          policy: { minimumConfidence: 0.7, minimumRelevance: 0.7 },
        },
      },
    }));
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions?: Record<string, unknown> };
      if (body.questions) return typeSafeSelectionResponse('vision')(input, init);
      return openAiStreamResponse('image accepted');
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'run', '--cwd', tempDir, '--runtime', 'memory', '--inspect', '--output', 'json',
        '--image', imagePath, 'Review this image.',
      ]);
      const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        resolvedConfig: { workspaceRoot: string; agentId: string };
        result: { status: string; output: string };
        inspection: { run: { executionContext: { fileAccess: { workspaceRoot: string; attachmentRoots: string[]; files: Array<{ path: string }> } } } };
      };

      expect(exitCode).toBe(0);
      expect(output.resolvedConfig).toMatchObject({ workspaceRoot: await realpath(selectedWorkspace), agentId: 'vision' });
      expect(output.result).toMatchObject({ status: 'success', output: 'image accepted' });
      expect(output.inspection.run.executionContext.fileAccess).toMatchObject({
        workspaceRoot: await realpath(selectedWorkspace),
        attachmentRoots: [await realpath(externalAttachments)],
        files: [expect.objectContaining({ path: await realpath(imagePath) })],
      });
    } finally {
      log.mockRestore();
      await Promise.all([
        rm(externalCatalog, { recursive: true, force: true }),
        rm(selectedWorkspace, { recursive: true, force: true }),
        rm(externalAttachments, { recursive: true, force: true }),
      ]);
    }
  });

  it('uses opt-in TypeSafe adaptive routing without changing the default selection path', async () => {
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({
      runtime: { mode: 'memory' },
      agent: { mode: 'auto', configPath: './agent.json' },
      agents: { dirs: ['./agents'] },
      executionRouting: { mode: 'adaptive', maxSpecialists: 2 },
      agentSelection: {
        engine: 'typesafe',
        typesafe: {
          model: 'jev-1.13.0',
          apiKeyEnv: 'TEST_TYPESAFE_API_KEY',
          policy: { minimumConfidence: 0.7, minimumRelevance: 0.7 },
        },
      },
    }));
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        state: { candidates: Array<{ id: string }> };
        questions: Record<string, unknown>;
      };
      const researcherIndex = body.state.candidates.findIndex((candidate) => candidate.id === 'researcher');
      const answers = Object.fromEntries(Object.keys(body.questions).map((key) => {
        if (key === 'execution_mode') return [key, { type: 'choice', choice: 'direct', confidence: 0.91, probabilities: { direct: 0.91, orchestration: 0.09 } }];
        if (key === 'direct_primary') return [key, { type: 'choice', choice: 'researcher', confidence: 0.9, probabilities: { researcher: 0.9 } }];
        if (key === `candidate_${researcherIndex}_text_relevant`) return [key, { type: 'noul', noul: 0.92 }];
        return [key, { type: 'noul', noul: 0.8 }];
      }));
      return new Response(JSON.stringify({ model: 'jev-1.13.0', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'run', '--dry-run', '--cwd', tempDir, '--output', 'json',
        'Research the latest browser automation APIs.',
      ]);
      const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        request?: { metadata?: { executionRouting?: Record<string, unknown> } };
      };

      expect(exitCode).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
      expect(output.request?.metadata?.executionRouting).toMatchObject({
        mode: 'direct',
        primaryAgentId: 'researcher',
        source: 'typesafe',
        routingModel: 'jev-1.13.0',
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe('adaptive-agent CLI attachment authority', () => {
  it('preserves audio attachments under the invocation workspace without adding broader authority', async () => {
    const invocationWorkspace = await mkdtemp(join(tmpdir(), 'adaptive-agent-invocation-'));
    const selectedWorkspace = await mkdtemp(join(tmpdir(), 'adaptive-agent-selected-'));
    try {
      const audioPath = join(invocationWorkspace, 'sample.mp3');
      await writeFile(audioPath, 'audio bytes');
      const spec: Parameters<typeof buildCliAttachmentExecutionContext>[0] = {
        mode: 'run',
        goal: 'Transcribe this.',
        contentParts: [{ type: 'audio', audio: { source: { kind: 'path', path: audioPath }, format: 'mp3' } }],
      };

      await expect(buildCliAttachmentExecutionContext(spec, invocationWorkspace)).resolves.toBeUndefined();
      await expect(buildCliAttachmentExecutionContext(spec, selectedWorkspace)).resolves.toMatchObject({
        fileAccess: {
          workspaceRoot: await realpath(selectedWorkspace),
          attachmentRoots: [await realpath(invocationWorkspace)],
          files: [expect.objectContaining({ path: await realpath(audioPath) })],
        },
      });
    } finally {
      await Promise.all([invocationWorkspace, selectedWorkspace].map((path) => rm(path, { recursive: true, force: true })));
    }
  });

  it('authorizes explicitly supplied absolute attachments outside the invocation workspace', async () => {
    const invocationWorkspace = await mkdtemp(join(tmpdir(), 'adaptive-agent-invocation-'));
    const selectedWorkspace = await mkdtemp(join(tmpdir(), 'adaptive-agent-selected-'));
    const desktopDirectory = await mkdtemp(join(tmpdir(), 'adaptive-agent-desktop-'));
    const downloadsDirectory = await mkdtemp(join(tmpdir(), 'adaptive-agent-downloads-'));
    try {
      const imagePath = join(desktopDirectory, 'face.jpeg');
      const audioPath = join(downloadsDirectory, 'sample.mp3');
      const unlistedPath = join(downloadsDirectory, 'unlisted.txt');
      await writeFile(imagePath, 'image bytes');
      await writeFile(audioPath, 'audio bytes');
      await writeFile(unlistedPath, 'not authorized');
      const authorized = await buildCliAttachmentExecutionContext({
        mode: 'run',
        goal: 'Review and transcribe these.',
        images: [{ path: imagePath }],
        contentParts: [{ type: 'audio', audio: { source: { kind: 'path', path: audioPath }, format: 'mp3' } }],
      }, selectedWorkspace);

      expect(authorized).toMatchObject({ fileAccess: {
        workspaceRoot: await realpath(selectedWorkspace),
        attachmentRoots: [await realpath(downloadsDirectory), await realpath(desktopDirectory)],
        files: expect.arrayContaining([
          {
            path: await realpath(imagePath),
            sizeBytes: 11,
            sha256: createHash('sha256').update('image bytes').digest('hex'),
          },
          expect.objectContaining({ path: await realpath(audioPath) }),
        ]),
      } });
      expect(JSON.stringify(authorized)).not.toContain(await realpath(unlistedPath));
    } finally {
      await Promise.all([invocationWorkspace, selectedWorkspace, desktopDirectory, downloadsDirectory].map((path) => rm(path, { recursive: true, force: true })));
    }
  });
});

describe('adaptive-agent single-run recovery commands', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-recovery-'));
    await writeAgentConfig(join(tempDir, 'agent.json'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('inspects a missing run as a compact json summary', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['inspect', 'missing-run', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as {
        command: string;
        runId: string;
        inspection: { run: unknown; eventCount: number; eventTypes: Record<string, number> };
      };

      expect(exitCode).toBe(1);
      expect(output).toMatchObject({
        command: 'inspect',
        runId: 'missing-run',
        inspection: { run: null, eventCount: 0, eventTypes: {} },
      });
    } finally {
      log.mockRestore();
    }
  });

  it('prints replay metadata as jsonl without re-executing anything', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['replay', '--run-id', 'missing-run', '--cwd', tempDir, '--output', 'jsonl']);
      const metadata = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;

      expect(exitCode).toBe(1);
      expect(metadata).toMatchObject({
        command: 'replay',
        runId: 'missing-run',
        type: 'run',
        run: null,
        eventCount: 0,
      });
    } finally {
      log.mockRestore();
    }
  });

  it('requests interrupt for a run id through the SDK boundary', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['interrupt', 'missing-run', '--cwd', tempDir, '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;

      expect(exitCode).toBe(0);
      expect(output).toEqual({ command: 'interrupt', runId: 'missing-run', status: 'requested' });
    } finally {
      log.mockRestore();
    }
  });

  it('explains missing resume runs when memory runtime hides a Postgres-backed run', async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://adaptive:asdf1234@localhost:5432/adaptive_agent';
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({ runtime: { mode: 'memory' } }));

    try {
      await expect(main(['resume', '--run-id', 'missing-run', '--cwd', tempDir])).rejects.toThrow(
        'Run missing-run was not found in the resolved memory runtime. DATABASE_URL is set, so this may be a Postgres-backed run; retry with --runtime postgres or update agent.settings.json runtime.mode to postgres.',
      );
    } finally {
      if (previousDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousDatabaseUrl;
      }
    }
  });
});

describe('adaptive-agent benchmark cases', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'adaptive-agent-bench-'));
    await mkdir(join(tempDir, 'fixtures'));
    await writeFile(join(tempDir, 'fixtures', 'image.png'), 'image');
    await writeFile(join(tempDir, 'fixtures', 'audio.mp3'), 'audio');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('loads generic benchmark cases from jsonl and resolves assets', async () => {
    const inputPath = join(tempDir, 'cases.jsonl');
    await writeFile(inputPath, [
      JSON.stringify({ id: 'case-1', dataset: 'custom', question: 'What is shown?', images: [{ path: './fixtures/image.png' }], expectedAnswer: 'image' }),
      JSON.stringify({ task_id: 'case-2', question: 'No asset' }),
    ].join('\n'));

    const cases = await loadBenchmarkCases(inputPath);
    expect(cases).toHaveLength(2);
    expect(cases[0]).toMatchObject({
      id: 'case-1',
      dataset: 'custom',
      question: 'What is shown?',
      expectedAnswer: 'image',
      images: [{ path: join(tempDir, 'fixtures', 'image.png') }],
    });
    expect(cases[1]?.id).toBe('case-2');
  });

  it('loads a single pretty-printed benchmark case object', async () => {
    const inputPath = join(tempDir, 'case.json');
    await writeFile(inputPath, JSON.stringify({ id: 'case-1', question: 'What is 2+2?' }, null, 2));

    const cases = await loadBenchmarkCases(inputPath);
    expect(cases).toEqual([{ id: 'case-1', question: 'What is 2+2?' }]);
  });

  it('normalizes GAIA rows and resolves attachments from files dir', async () => {
    const inputPath = join(tempDir, 'gaia.jsonl');
    await writeFile(inputPath, JSON.stringify({
      task_id: 'gaia-1',
      Question: 'What is in the image?',
      file_name: 'image.png',
      Level: '1',
      'Final answer': 'coin',
    }));

    const cases = await loadGaiaBenchmarkCases(inputPath, tempDir, 'fixtures', 'validation');
    expect(cases).toEqual([{
      id: 'gaia-1',
      dataset: 'gaia',
      split: 'validation',
      level: '1',
      question: 'What is in the image?',
      images: [{ path: join(tempDir, 'fixtures', 'image.png'), name: 'image.png' }],
      expectedAnswer: 'coin',
      metadata: { source: 'gaia', fileName: 'image.png', level: '1', split: 'validation' },
    }]);
  });

  it('normalizes GAIA audio attachments as audio content parts', async () => {
    const inputPath = join(tempDir, 'gaia-audio.jsonl');
    await writeFile(inputPath, JSON.stringify({
      task_id: 'gaia-audio-1',
      Question: 'What is said in the audio?',
      file_name: 'audio.mp3',
      'Final answer': 'hello',
    }));

    const cases = await loadGaiaBenchmarkCases(inputPath, tempDir, 'fixtures', 'validation');
    expect(cases).toEqual([{
      id: 'gaia-audio-1',
      dataset: 'gaia',
      split: 'validation',
      question: 'What is said in the audio?',
      contentParts: [{ type: 'audio', audio: { source: { kind: 'path', path: join(tempDir, 'fixtures', 'audio.mp3') }, format: 'mp3', name: 'audio.mp3' } }],
      expectedAnswer: 'hello',
      metadata: { source: 'gaia', fileName: 'audio.mp3', split: 'validation' },
    }]);
  });

  it('filters benchmark cases by attachment type', () => {
    const cases: BenchmarkCase[] = [
      { id: 'image', question: 'image?', images: [{ path: '/tmp/image.png' }] },
      { id: 'audio', question: 'audio?', contentParts: [{ type: 'audio', audio: { source: { kind: 'path', path: '/tmp/audio.mp3' }, format: 'mp3' } }] },
      { id: 'video', question: 'video?', contentParts: [{ type: 'file', file: { source: { kind: 'path', path: '/tmp/video.mp4' } } }] },
      { id: 'other', question: 'file?', contentParts: [{ type: 'file', file: { source: { kind: 'path', path: '/tmp/notes.pdf' } } }] },
      { id: 'mixed', question: 'mixed?', images: [{ path: '/tmp/image.png' }], contentParts: [{ type: 'file', file: { source: { kind: 'path', path: '/tmp/notes.pdf' } } }] },
      { id: 'none', question: 'no attachment?' },
    ];

    expect(selectIdsByType(cases, 'image')).toEqual(['image', 'mixed']);
    expect(selectIdsByType(cases, 'audio')).toEqual(['audio']);
    expect(selectIdsByType(cases, 'video')).toEqual(['video']);
    expect(selectIdsByType(cases, 'other')).toEqual(['other', 'mixed']);
  });

  it('summarizes GAIA dry-run task attachment details', async () => {
    const inputPath = join(tempDir, 'gaia-dry-run.jsonl');
    await writeFile(inputPath, [
      JSON.stringify({ task_id: 'gaia-image', Question: 'What is in the image?', file_name: 'image.png', Level: '1' }),
      JSON.stringify({ task_id: 'gaia-none', Question: 'No attachment' }),
    ].join('\n'));

    const cases = await loadGaiaBenchmarkCases(inputPath, tempDir, 'fixtures', 'validation');

    expect(summarizeGaiaDryRunTasks(cases)).toEqual([
      {
        taskId: 'gaia-image',
        attachmentType: 'image',
        fileName: 'image.png',
        path: join(tempDir, 'fixtures', 'image.png'),
        level: '1',
        split: 'validation',
      },
      {
        taskId: 'gaia-none',
        attachmentType: 'none',
        split: 'validation',
      },
    ]);
  });

  it('dry-runs eval cases without requiring an output path', async () => {
    await writeAgentConfig(join(tempDir, 'agent.json'));
    const inputPath = join(tempDir, 'cases-dry-run.jsonl');
    await writeFile(inputPath, JSON.stringify({ id: 'case-1', question: 'What is 2+2?' }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main(['eval', 'cases', '--input', inputPath, '--cwd', tempDir, '--swarm', '2', '--dry-run', '--output', 'json']);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;

      expect(exitCode).toBe(0);
      expect(output.dryRun).toBe(true);
      expect(output).not.toHaveProperty('gaiaTasks');
      expect(output.benchmark).toMatchObject({ dataset: 'cases', selectedCases: 1, totalCases: 1, requests: 0, swarm: 2 });
      expect(output.tools).toEqual(['read_file']);
    } finally {
      log.mockRestore();
    }
  });

  it('dry-runs eval gaia and lists task attachment details', async () => {
    await writeAgentConfig(join(tempDir, 'agent.json'));
    const inputPath = join(tempDir, 'gaia-dry-run-main.jsonl');
    await writeFile(inputPath, JSON.stringify({
      task_id: 'gaia-1',
      Question: 'What is in the image?',
      file_name: 'image.png',
      Level: '1',
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'eval', 'gaia',
        '--input', inputPath,
        '--files-dir', 'fixtures',
        '--split', 'validation',
        '--cwd', tempDir,
        '--dry-run',
        '--output', 'json',
      ]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as Record<string, unknown>;

      expect(exitCode).toBe(0);
      expect(output.benchmark).toMatchObject({ dataset: 'gaia', selectedCases: 1, totalCases: 1, requests: 0 });
      expect(output.gaiaTaskCount).toBe(1);
      expect(output.gaiaTasks).toEqual([{
        taskId: 'gaia-1',
        attachmentType: 'image',
        fileName: 'image.png',
        path: join(tempDir, 'fixtures', 'image.png'),
        level: '1',
        split: 'validation',
      }]);
    } finally {
      log.mockRestore();
    }
  });

  it('preserves settings env for eval gaia dry-run when interaction flags override settings', async () => {
    await writeAgentConfig(join(tempDir, 'agent.json'));
    await writeFile(join(tempDir, 'agent.settings.json'), JSON.stringify({
      env: {
        WEB_SEARCH_PROVIDER: 'serper',
        SERPER_API_KEY: 'serper-key',
      },
    }));
    const inputPath = join(tempDir, 'gaia-dry-run-serper.jsonl');
    await writeFile(inputPath, JSON.stringify({
      task_id: 'gaia-1',
      Question: 'What is 2+2?',
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const exitCode = await main([
        'eval', 'gaia',
        '--input', inputPath,
        '--cwd', tempDir,
        '--dry-run',
        '--output', 'json',
        '--approval', 'auto',
        '--clarification', 'fail',
      ]);
      const output = JSON.parse(String(log.mock.calls[0]?.[0])) as { webSearch?: { provider?: string } };

      expect(exitCode).toBe(0);
      expect(output.webSearch?.provider).toBe('serper');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects swarm eval runs with interactive settings', async () => {
    await writeAgentConfig(join(tempDir, 'agent.json'));
    const inputPath = join(tempDir, 'cases-swarm-interactive.jsonl');
    await writeFile(inputPath, JSON.stringify({ id: 'case-1', question: 'What is 2+2?' }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(main([
        'eval', 'cases',
        '--input', inputPath,
        '--out', join(tempDir, 'results.jsonl'),
        '--cwd', tempDir,
        '--swarm', '2',
      ])).rejects.toThrow('--swarm > 1 requires non-interactive eval settings');
    } finally {
      log.mockRestore();
    }
  });
});

function selectIdsByType(cases: BenchmarkCase[], evalType: BenchmarkAttachmentType): string[] {
  return selectBenchmarkCases(cases, { evalOffset: 0, evalType } as ManualTestCliOptions, new Set()).map((benchmarkCase) => benchmarkCase.id);
}

async function writeAgentConfig(path: string): Promise<void> {
  await writeFile(
    path,
    JSON.stringify({
      id: 'agent',
      name: 'Agent',
      invocationModes: ['chat', 'run'],
      defaultInvocationMode: 'chat',
      model: { provider: 'ollama', model: 'qwen3.5' },
      tools: ['read_file'],
    }),
  );
}

function typeSafeSelectionResponse(selectedAgentId: string) {
  return async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
    const relevanceAnswers = Object.fromEntries(
      Object.keys(body.questions)
        .filter((key) => key.endsWith('_relevant'))
        .map((key) => [key, { type: 'noul', noul: 0.94 }]),
    );
    return new Response(JSON.stringify({
      model: 'jev-1.13.0',
      answers: {
        ...relevanceAnswers,
        selection: {
          type: 'choice',
          choice: selectedAgentId,
          confidence: 0.91,
          probabilities: { [selectedAgentId]: 0.91 },
        },
      },
      usage: { input_tokens: 100, output_tokens: 10 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

function openAiStreamResponse(content: string): Response {
  const chunks = [
    { id: 'response-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content }, finish_reason: null }] },
    { id: 'response-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
  ];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('adaptive-agent pretty rendering', () => {
  it('formats decomposed swarm subtasks for CLI output', () => {
    const rendered = formatSwarmSubtasks([
      { id: 'subtask-1', subObjective: 'Research the market.', targetAgentId: 'market' },
      { id: 'subtask-2', subObjective: 'Draft the pricing model.', targetAgentId: 'pricing' },
    ]);

    expect(rendered).toBe([
      'subtasks:',
      '  1. subtask-1 -> market: Research the market.',
      '  2. subtask-2 -> pricing: Draft the pricing model.',
    ].join('\n'));
  });

  it('wraps long swarm subtasks under the objective column', () => {
    const rendered = formatSwarmSubtasks([
      {
        id: 'subtask-1',
        subObjective: 'Step 1 - Core Architectural Paradigms: Conduct a comprehensive survey of agent systems and compare patterns.',
        targetAgentId: 'default-agent',
      },
    ], 72);

    expect(rendered).toBe([
      'subtasks:',
      '  1. subtask-1 -> default-agent: Step 1 - Core Architectural Paradigms:',
      '                                 Conduct a comprehensive survey of agent',
      '                                 systems and compare patterns.',
    ].join('\n'));
  });

  it('formats the swarm execution plan with session, coordinator, and subtasks', () => {
    const rendered = formatSwarmExecutionPlan('session-1', 'coordinator-run-1', [
      { id: 'subtask-1', subObjective: 'Research the market.', targetAgentId: 'market' },
      { id: 'subtask-2', subObjective: 'Draft the pricing model.', targetAgentId: 'pricing' },
    ]);

    expect(rendered).toBe([
      'orchestration: session=session-1 coordinator=coordinator-run-1',
      'subtasks:',
      '  1. subtask-1 -> market: Research the market.',
      '  2. subtask-2 -> pricing: Draft the pricing model.',
    ].join('\n'));
  });

  it('formats swarm run statuses with one worker per line', () => {
    const rendered = formatSwarmRunStatuses({
      subtaskResults: [
        { subtaskId: 'subtask-1', runId: 'run-1', status: 'succeeded' },
        { subtaskId: 'subtask-2', runId: 'run-2', status: 'failed', errorCode: 'MODEL_ERROR' },
      ],
      qualityRunId: 'quality-run-1',
      synthesizerRunId: 'synth-run-1',
    });

    expect(rendered).toBe([
      'runs:',
      '  workers:',
      '    - subtask-1: run=run-1 status=succeeded',
      '    - subtask-2: run=run-2 status=failed error=MODEL_ERROR',
      '  quality: run=quality-run-1',
      '  synthesizer: run=synth-run-1',
    ].join('\n'));
  });

  it('renders object summaries for coordinator decomposition failures', () => {
    const rendered = formatCoordinatorDecompositionFailure({
      status: 'failure',
      runId: 'coordinator-run-1',
      code: 'MODEL_ERROR',
      error: 'Upstream provider returned an error.',
      stepsUsed: 1,
      usage: {
        promptTokens: 10,
        completionTokens: 0,
        estimatedCostUSD: 0,
        provider: 'mesh',
        model: 'qwen/qwen3.5',
      },
    });

    expect(rendered).toContain('Coordinator decomposition failed:');
    expect(rendered).toContain('"status": "failure"');
    expect(rendered).toContain('"code": "MODEL_ERROR"');
    expect(rendered).toContain('"error": "Upstream provider returned an error."');
    expect(rendered).not.toContain('[object Object]');
  });

  it('renders markdown strings for pretty output', () => {
    const rendered = renderPrettyString('# Heading\n\n- one\n- two');
    expect(rendered).toContain('Heading');
    expect(rendered).toContain('one');
    expect(rendered).toContain('two');
  });

  it('does not wrap markdown list items in reset-only ANSI sequences', () => {
    const rendered = renderPrettyString([
      '### Important Notes',
      '',
      '* Simon Willison has **967 repositories** on GitHub',
      '* He has published **354 projects** on PyPI',
    ].join('\n'));

    expect(rendered).not.toContain('\x1B[0m');
    expect(stripAnsi(rendered)).not.toContain('0mSimon Willison');
    expect(stripAnsi(rendered)).not.toContain('GitHub0m');
  });

  it('styles CLI assistant output using tui message settings', () => {
    const rendered = stripAnsi(renderStyledPrettyMessage('assistant', '# Heading', {
      messages: {
        assistant: {
          prefix: 'magenta',
          body: 'cyan',
        },
      },
    }));

    expect(rendered).toContain('assistant>');
    expect(rendered).toContain('Heading');
  });

  it('formats interactive chat responses in a wrapped role column on wide terminals', () => {
    const rendered = stripAnsi(formatInteractiveChatResult({
      status: 'success',
      runId: '524416f9-5ec3-4c88-88af-4fc177b9676d',
      output: 'This is a long assistant response that should wrap under the message column instead of spilling across the terminal.',
      stepsUsed: 1,
      usage: { promptTokens: 3747, completionTokens: 360, totalTokens: 4200, estimatedCostUSD: 0.0005 },
    }, {}, 72));

    expect(rendered).toContain('assistant   │ This is a long assistant response that should wrap under');
    expect(rendered).toContain('            │ the message column instead of spilling across the');
    expect(rendered).toContain('            │ run 524416f9 · 1 step · prompt 3747 · completion 360');
    expect(rendered).not.toContain('status: success');
  });

  it('renders compact context ref resolution event details', () => {
    const summary = summarizeAgentEvent({
      type: 'context.refs.resolved',
      runId: 'run-123456789',
      createdAt: '2026-07-10T12:00:00.000Z',
      payload: {
        refs: [{ kind: 'run', id: 'source-1' }],
        resolved: [{ kind: 'run', id: 'source-1', truncated: true }],
        totalBytes: 4096,
      },
    });

    expect(formatAgentEventSummary(summary)).toContain('refs=1 bytes=4096 truncated=1');
  });

  it('formats interactive chat responses as stacked blocks on narrow terminals', () => {
    const rendered = stripAnsi(formatInteractiveChatResult({
      status: 'success',
      runId: '524416f9-5ec3-4c88-88af-4fc177b9676d',
      output: 'Short screens should use a stacked layout.',
      stepsUsed: 2,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimatedCostUSD: 0 },
    }, {}, 40));

    expect(rendered).toContain('assistant\n');
    expect(rendered).toContain('────────────────────────────────────────');
    expect(rendered).toContain('Short screens should use a stacked');
    expect(rendered).toContain('run 524416f9 · 2 steps · prompt 10');
    expect(rendered).not.toContain('│');
  });

  it('hard-wraps long unbroken divider lines inside interactive chat output', () => {
    const rendered = stripAnsi(formatInteractiveChatResult({
      status: 'success',
      runId: '524416f9-5ec3-4c88-88af-4fc177b9676d',
      output: ['Before divider', '', '-'.repeat(160), '', 'After divider'].join('\n'),
      stepsUsed: 1,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimatedCostUSD: 0 },
    }, {}, 72));

    for (const line of rendered.split(/\r?\n/)) {
      expect(line.length).toBeLessThanOrEqual(72);
    }
    expect(rendered).toContain('            │ ----------------------------------------------------------');
    expect(rendered).toContain('            │ After divider');
  });

  it('omits the prefix when the configured message style disables it', () => {
    const rendered = stripAnsi(renderStyledPrettyMessage('progress', 'Checking available data', {
      messages: {
        progress: {
          showPrefix: false,
          body: 'green',
        },
      },
    }));

    expect(rendered.trim()).toBe('\u29bf Checking available data');
  });

  it('keeps the prefix and first content line together when the content starts with a newline', () => {
    const rendered = stripAnsi(renderStyledPrettyMessage('assistant', '\nLeading line', {
      messages: {
        assistant: {
          prefix: 'green',
        },
      },
    }));

    expect(rendered.startsWith('assistant> Leading line')).toBe(true);
  });

  it('trims trailing blank lines from rendered CLI messages', () => {
    const rendered = stripAnsi(renderStyledPrettyMessage('progress', 'Checking available data', {
      messages: {
        progress: {
          prefix: 'green',
        },
      },
    }));

    expect(rendered.endsWith('\n')).toBe(false);
    expect(rendered).toBe('progress> Checking available data');
  });

  it('formats tool progress summaries from tool inputs', () => {
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'read_file', input: { path: '/tmp/reports/summary.md' } },
    })).toBe('read_file summary.md');
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'read_file', input: { path: 'archive.zip#docs/report.md' } },
    })).toBe('read_file report.md');
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'list_directory', input: { path: 'packages/core', filter: 'tool' } },
    })).toBe('list_directory tool');
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'read_web_page', input: { url: 'https://www.example.com/docs/start?x=1' } },
    })).toBe('read_web_page example.com');
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'search_files', input: { query: 'needle' } },
    })).toBe('search_files needle');
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'write_file', input: { type: 'object', keyCount: 2, preview: { path: '/tmp/out/report.md', content: 'draft' } } },
    })).toBe('write_file report.md');
  });

  it('truncates long shell and web search progress details', () => {
    const longCommand = 'bunx vitest run packages/agent-sdk/src/adaptive-agent.test.ts --runInBand';
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'shell_exec', input: { command: longCommand } },
    })).toBe(`shell_exec ${longCommand.slice(0, 50)}...`);
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'web_search', input: { query: 'a'.repeat(51) } },
    })).toBe(`web_search ${'a'.repeat(50)}...`);
  });

  it('falls back to only the tool name when progress input is unavailable', () => {
    expect(extractToolProgressContent({
      type: 'tool.started',
      payload: { toolName: 'read_file' },
    })).toBe('read_file');
  });

  it('prints assistant progress and tool progress for tool start events', () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((value: unknown) => {
      errors.push(stripAnsi(String(value)));
    });

    try {
      printProgressEvent({
        type: 'tool.started',
        runId: 'run-1',
        payload: {
          toolName: 'read_file',
          assistantContent: 'Checking the README first.',
          input: { path: '/workspace/README.md' },
        },
      }, new Map(), {}, 3, 100);
    } finally {
      spy.mockRestore();
    }

    expect(errors).toEqual([
      'progress> Checking the README first.',
      'progress> read_file README.md',
    ]);
  });
});

function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}
