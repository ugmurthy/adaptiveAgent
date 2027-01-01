# Testing read-only memory inspection

The memory feature exposes inspection-only cards from persisted SQLite or
Postgres history through `memory status`, `memory search`, and `memory show`.
It does not reuse answers or inject history into `run` or `chat`.

Use the automated fixtures first. They need no provider credentials or existing
history. Then use the manual walkthrough to check coverage and usefulness against
your own history. Do not edit a live runtime database to manufacture test cases.

## Run the focused regression tests

From the repository root, with Bun and workspace dependencies installed, build
the gateway package exports required by SDK/CLI imports on a fresh checkout:

```bash
bun run --cwd packages/gateway-protocol build
bun run --cwd packages/gateway-client build
bun run --cwd packages/capability-gateway build
```

Then run the focused tests:

```bash
(cd packages/agent-sdk && bunx vitest run src/memory.test.ts)
bun test ./packages/cli/src/memory-command.bun.ts
bun test ./packages/trace-session/src/memory-evidence.bun.ts
```

The SDK tests cover card eligibility, intent-only matching, scope before ranking,
orchestration contributors, context dependencies, and bounded/redacted previews.
They also check multipart runtime envelopes: only the goal becomes searchable,
not input, context, or attachment fallback text. Failed/cancelled executions with
a skipped final stage retain terminal-run evidence without a fake final-result
link. Inference mode must come from `executionContext.inferenceMode`.
The CLI tests create disposable SQLite history using core migrations and exercise
the real command entry point. They check exact-scope search, explicit broadening,
zero hits, refreshed cards, unavailable profiles, invalid arguments, and missing
sources. Both `memory status --spec ...` and `--spec ... memory status` must reject
the execution flag; ordinary spec commands and help still work. An unavailable
model and tool handler, a network-call trap, and a database hash comparison check
that inspection does not execute tasks or modify the source.
The reader tests cover SQLite consistency, read-only enforcement, evidence
normalization, revisions, malformed sources, and aggregate safety limits.

Postgres cases in the reader suite are **skipped unless explicitly enabled**.
Use a disposable local database and a role allowed to create/drop schemas:

```bash
TRACE_MEMORY_TEST_DATABASE_URL="$LOCAL_TEST_DATABASE_URL" \
  bun test ./packages/trace-session/src/memory-evidence.bun.ts
```

Set `LOCAL_TEST_DATABASE_URL` to your local test connection string first. The suite
accepts only a loopback host (`localhost`, `127.0.0.1`, or `[::1]`), creates random
`trace_memory_*` schemas, and drops them during cleanup. These tests write fixture
data; the inspection reader itself uses a repeatable-read, read-only transaction.
Do not point this command at shared or production data, even through a tunnel.

Before submitting changes, run the affected package suites and boundary checks:

```bash
bun run agent:test
bun run cli:test
bun run trace-session:test
bun run boundaries:test
bun run boundaries:check
```

To include Postgres in the full trace suite, prefix `bun run trace-session:test`
with `TRACE_MEMORY_TEST_DATABASE_URL="$LOCAL_TEST_DATABASE_URL"` as above.

## Inspect existing history manually

Run these commands from the repository root to test this checkout, rather than an
older globally installed CLI. Build the gateway prerequisites above first; no CLI
build is required. Choose an existing workspace, its settings file, and the agent
profile that produced the history:

```bash
MEMORY_WORKSPACE="/absolute/path/to/workspace"
MEMORY_SETTINGS="/absolute/path/to/agent.settings.json"
MEMORY_AGENT="/absolute/path/to/agent.json"

memory_cli() {
  bun run cli memory "$@" \
    --cwd "$MEMORY_WORKSPACE" \
    --settings "$MEMORY_SETTINGS" \
    --agent "$MEMORY_AGENT"
}

memory_cli --help
memory_cli status
memory_cli status --output json
```

The settings must select an **existing durable source**: `runtime.mode: "sqlite"`
with the intended `runtime.sqlitePath`, or `runtime.mode: "postgres"` with its
configured database connection. `memory` does not accept `--runtime` or
`--database-url`; select the source through `--settings`. Inspection never creates
or migrates the source, even if its settings enable `autoMigrate`.

Expect `source.kind` to match the selected backend, `indexMode: "in-memory"`, and
`complete: true`. Check `coverage`, `scope`, `scopeError`, and
`scopedEligibleSubjects`. Source-wide eligible counts can exceed the current
scope. A missing profile leaves source coverage available with `scope: null` and
a scope error; it does not prevent `status` from succeeding.

### Search intent and inspect a card

Replace the example words with terms from a known historical objective:

```bash
memory_cli search "timeout report" --limit 5
memory_cli search "timeout report" --limit 5 --output json
```

Expect at most five hits from the current workspace, selected agent identity,
and exact current agent fingerprint. Matching uses bounded original, effective,
or prepared intent, not results, tool output, or whole transcripts. Each hit
reports `matchedTerms`, `matchedFields`, `fingerprintMatch`, and a `card.key`.

Copy one returned key and the top-level `sourceRevision` into these variables:

```bash
CARD_KEY="mem1_key_from_search"
SOURCE_REVISION="64_hex_source_revision_from_search"
memory_cli show "$CARD_KEY"
memory_cli show "$CARD_KEY" --revision "$SOURCE_REVISION" --output json
memory_cli show "$CARD_KEY" --output jsonl
```

Check that the card identifies the expected run, native outcome, result preview,
evidence locators, and warnings, with `inspectionOnly: true`. Recorded `false`,
`0`, and JSON `null` must remain distinct from a missing result. Errors and shell
exit observations are evidence, not a correctness verdict. Explicit context
references mean `context.dependency: "required"`; otherwise dependency remains
`"unknown"`, including for multi-turn chat without explicit references.

With no concurrent source changes, `changedSinceRevision` should be `false`.
After a normal runtime operation changes consumed evidence, show the saved key
with the old revision again: expect refreshed evidence and
`changedSinceRevision: true`, provided the card still qualifies. This detects
source-wide changes, not just changes to that card. Never update live rows merely
to force this result; the automated fixtures cover it deterministically.

### Check scope and no-match behavior

```bash
memory_cli search "timeout report" --all-fingerprints
memory_cli search "timeout report" --all-fingerprints --all-agents
memory_cli search "timeout report" --all-fingerprints --all-agents --all-workspaces
memory_cli search "memory-no-match-7f496ba0"
memory_cli search "timeout report" --all-agents
```

The first three commands explicitly broaden configuration, then agent, then
workspace scope. Changed-profile cards should appear only when fingerprints are
broadened; other or unknown workspaces require `--all-workspaces`. Broadening
never admits unfingerprinted content or makes child/stage/continuation runs
independent hits. Only closed eligible roots (`succeeded`, `failed`, `cancelled`)
qualify; in-flight and interrupted runs are excluded.

A query absent from intent returns exit code 0 and no hits. The last command must
fail with a nonzero exit code because `--all-agents` requires
`--all-fingerprints`. Search also fails if the current profile cannot be resolved,
even with broadened flags; `show` can still inspect an existing key without the
historical profile. Use the fixture tests for profile deletion and source changes
rather than removing real profiles.

If the source contains eligible orchestration history, also run:

```bash
memory_cli status --kind orchestration
memory_cli search "timeout report" --kind orchestration
```

Use terms from the enclosing objective. Expect contributor fingerprint maps and
stage links, rather than a single-agent fingerprint claim. This mode keeps
workspace scope but does not filter by the selected agent/fingerprint.
Observations cover only the final run, or one recorded failed/cancelled
contributor for an execution that stops early. Check the scope warning and error
evidence locator; a skipped final stage without a run must have no final-result
link. All materialized contributors must still have valid fingerprints. If no
such history exists, record this manual case as untested; the SDK fixtures cover
extraction and matching.

## Interpret failures and record acceptance

- Zero source coverage can be valid for older, unfingerprinted history. Compare
  source exclusions with scoped counts before concluding that search is broken.
- A missing SQLite file must fail without creating a database. Nondurable,
  unsupported, corrupt, or oversized sources must fail explicitly, without
  returning a partial index. The limits are 50,000 total records and 32 MiB of
  serialized evidence; the fixture suite exercises both limits.
- To compare a SQLite database hash before and after inspection, use a consistent
  disposable copy with writers stopped. Hashing only a live main file in WAL mode
  is not a reliable mutation check. The CLI fixtures perform the stable comparison;
  reader fixtures separately test concurrent writers and read-only enforcement.
- Previews are bounded and redaction is best-effort. Check redaction/truncation
  flags and review excerpts before sharing. Never use real credentials as test
  text or publish database connection strings or private history.

Record the tested commit, OS/Bun version, backend, commands and exit codes,
source/scoped coverage, and any untested cases. Run the manual walkthrough once
per backend you intend to support. Passing fixture tests does not establish useful
coverage of your actual history, and a matching fingerprint does not establish
equivalent inputs, permissions, environment, or answer correctness.
