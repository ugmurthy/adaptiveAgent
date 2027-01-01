# Building and releasing the CLI

The CLI version lives in `packages/cli/package.json`. Local bundles, compiled
binaries, npm packages, and GitHub assets use that version. Builds do not query
npm or increment versions. Development builds also show their source commit;
`.dirty` means tracked source changes were present at build time.

Releases build all four targets on your Apple Silicon Mac. Your Mac smoke-tests
and publishes `@adaptive-agent/cli-darwin-arm64` using `NODE_AUTH_TOKEN`. GitHub
tests Linux ARM64, Linux x64, and Windows x64 natively, then publishes those
packages and `@adaptive-agent/cli` using trusted publishing. No hosted macOS
runner or Intel macOS build is used.

## Configure the Mac and npm before releasing

Use native Apple Silicon macOS, stable Bun **>=1.3.10 and <2.0.0**, Node
**>=22.14**, npm **11.21.x or newer npm 11.x**, Git, and GitHub CLI (`gh`).
GitHub CI pins Bun 1.3.10 independently; your Mac does not need that exact patch.
Install dependencies with
`bun install --frozen-lockfile`. The archive tools `tar`, `zip` (or `ditto`),
and `shasum` (or `sha256sum`) must be on PATH. Cross-compilation downloads Bun
target runtimes when needed. Sign in with `gh auth login`; your GitHub account
needs repository-variable read access, branch/tag push permission, release-asset
write permission, and Actions dispatch/read permission.

For **only `@adaptive-agent/cli-darwin-arm64`**, create an npm granular access
token with:

- Package permission **Read and write (publish and stage)**, not stage-only.
- Access restricted to that one package, rather than the whole scope.
- **Bypass two-factor authentication** enabled for noninteractive publishing.
- A short expiration that covers the release, including the wait for GitHub.

That package's Publishing access must permit granular bypass-2FA tokens. The
setting **Require two-factor authentication and disallow tokens** prevents this
local workflow. Organization-management permission alone does not grant package
publishing permission. See [npm's token instructions](https://docs.npmjs.com/creating-and-viewing-access-tokens).

**Token publishing has a deadline:** [npm's current documentation](https://docs.npmjs.com/about-access-tokens#direct-publishing-is-being-deprecated)
says direct publishing with granular tokens will be removed in January 2027.
This implementation uses the requested direct token path while npm permits it.
After removal, the macOS publication step will need npm's staging/interactive
approval flow or a trusted publisher. It will fail closed rather than silently
change authentication or publish from GitHub.

Read the token privately in your Mac's default zsh shell:

```sh copy Copy Token Prompt
read -rs 'NODE_AUTH_TOKEN?npm token: '; echo
export NODE_AUTH_TOKEN
```

Do not paste it into this thread, source files, or GitHub secrets. `NPM_TOKEN`
and `NODE_AUTH_TOKEN` can hold the same npm credential, but they are not automatic
aliases. This command reads only `NODE_AUTH_TOKEN`. It passes the credential only
to local npm authentication/publication calls, never to builds, smoke-test
binaries, uploads, or GitHub. Temporary npm configuration contains an environment
variable reference, not the token value.

## GitHub uses four trusted publishers without tokens

Configure npm trusted publishing for these packages:

- `@adaptive-agent/cli`
- `@adaptive-agent/cli-linux-arm64`
- `@adaptive-agent/cli-linux-x64`
- `@adaptive-agent/cli-win32-x64`

Use the following case-sensitive settings for each:

| Field | Value |
| --- | --- |
| Organization or user | `ugmurthy` |
| Repository | `adaptiveAgent` |
| Workflow filename | `release.yml` |
| Environment name | Leave blank |
| Allowed actions | Both `npm publish` and `npm dist-tag` |

The previously configured macOS trusted publisher is unused by this workflow.
Keep the repository variable `NPM_TRUSTED_PUBLISHING_READY=true`. It acknowledges
setup; it cannot prove npm publish permission. Check publisher expiry before
releasing, especially after an unsuccessful first release. See
[npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers).

Do not expose `NODE_AUTH_TOKEN` or `NPM_TOKEN` in the workflow environment. CI
rejects token fallback and uses `id-token: write`. An unused repository token
secret is not read. Provenance generation is disabled because the artifacts are
built locally; CI does not claim to have built them.

The import job requires `contents: write` because GitHub lists draft releases
only for tokens with push access. A read-only token can report that no retained
bundle exists even when your own `gh` login can see it. This permission is scoped
to the import job; smoke-test jobs retain read-only repository access. The
publish job separately needs write access to upload assets and promote releases.

## Preview, then release from a clean main checkout

Commit and push the changes you want to release first. Local `main` must exactly
match `origin/main`, with no tracked or untracked source changes. No manual
`ADAPTIVE_AGENT_RELEASE_TAG` input or `git tag` step is needed.

```sh copy Copy Release Preview
git pull --ff-only
bun run release -- patch --dry-run
```

The preview queries npm and GitHub but writes nothing and does not require the
npm token. When the plan is correct and the token is available:

```sh copy Copy Release Command
bun run release -- patch --push
```

`minor`, `major`, or an explicit version such as `0.2.0-preview.1` can replace
`patch`. The next version exceeds the manifest, all supported npm packages, and
remote version tags, including partially published versions. Do not reuse or
move `v0.1.53`: that tag contains the older hosted-macOS workflow. Start a new
release containing this hybrid implementation.

The command checks authentication and runs release-critical tests and boundary
checks before bumping the CLI manifest and lockfile. It commits the bump, creates
the matching annotated tag, and pushes both atomically. It then builds from that
clean committed source into `dist/releases/v<version>/`, packs exact npm tarballs,
and runs native macOS archive, runtime, initialization, and npm-wrapper smoke
tests. Different releases do not share staging directories.

Before any npm write, it validates and uploads a hash-pinned bundle to a draft
GitHub release without overwriting an existing bundle. Your Mac publishes only
the macOS package under a temporary npm tag, then dispatches GitHub with the
bundle's SHA-256. GitHub imports those exact bytes, runs the three remaining
native smoke jobs, and publishes the other platforms and wrapper through OIDC.
It submits all missing packages, platforms first and wrapper last, without
waiting for public visibility between submissions. A publish error still stops
the command immediately. After submissions, it checks pending versions together
every 10 seconds for up to 10 minutes total, reporting each package as its public
integrity matches the retained tarball, plus the remaining packages and wait time.
The local macOS publish uses the same visibility wait for its one package.
All five exact npm versions must exist with matching integrity before channel
promotion. Public availability under `release-<version>` does not change `latest`
or `preview`; the default npm page can still show the previous release.

If the shared wait expires, the error lists the packages still pending and the
verified count. No channel promotion occurs. Check npm stage/review status and
public availability before retrying with the same retained artifacts. Do not
rebuild or bump the version to bypass a visibility delay. Recovery skips public,
byte-identical packages; acceptance alone does not make a package public or safe
to republish.

**Keep the command running until GitHub finishes.** GitHub promotes its four npm
packages and publishes/verifies the GitHub release and Linux installer. The local
command waits for that exact run to succeed, then promotes the macOS package's
`latest` (or `preview`) tag using your local token. Successful command completion
means this sequence finished, not merely that CI started.

Channel verification also polls pending tags together every 10 seconds for up to
10 minutes after submitting the tag updates, separately from package visibility.
It reports each confirmed tag and the remaining tags. Older or missing registry
values can reflect propagation; a newer version stops verification immediately
instead of retrying a backward update. This applies to both GitHub promotion and
the final local macOS promotion. The publish job allows 30 minutes for both wait
phases and the release checks.

If tag verification times out, the updates may already have taken effect. The
command reports pending tags and refuses to claim success. Retry recovery with
the retained artifacts; do not rebuild or republish existing package versions.

npm and GitHub cannot commit atomically. A failure during promotion can leave
channel pointers temporarily different. Recovery skips only byte-identical
published versions and refuses conflicting bytes or backward npm channel moves.
Normal releases still depend on Linux ARM64/x64 and Windows hosted-runner
availability; this removes the hosted macOS dependency, not all CI queues.

## Resume the same release after a failure

If the initial atomic push fails, keep the local release commit/tag and retry
the exact atomic push printed by the command. Neither remote ref changes on an
atomic-push failure. Never force-push or recreate a published tag.

After the tag exists remotely, stay on its exact clean commit, keep or refresh
`NODE_AUTH_TOKEN`, and resume using the tag printed by the failed command:

```sh copy Copy Resume Example
bun run release -- resume v0.1.54 --push
```

This example assumes the next release is `v0.1.54`; use your actual tag. Resume
reuses that version's local bundle and repeats smoke checks. If it has not built
yet, it can build only while no npm package at that version exists. It does not
bump the version. It dispatches another guarded CI run and waits for final local
promotion, so it also recovers an interrupted wait or macOS dist-tag failure.

When GitHub already retains the bundle, local staging compares its recorded
SHA-256 with the local archive and skips the download if they match. A mismatch
or malformed/unsupported digest stops recovery without overwriting anything.
If GitHub supplies no digest, staging downloads a temporary copy and compares
its hash instead. Local archive and manifest validation still runs. GitHub CI
and explicit bundle restoration still download the artifact they need to use.

If local files were lost, use `--bundle-sha256` with the exact digest printed at
staging, also recorded as the Actions dispatch input. Recovery downloads the
retained `release-bundle-v<version>.tar.gz` GitHub release asset, verifies its
digest, paths, file types, checksums, commit, and macOS smoke receipt before use.
It never rebuilds a partially published version. CI also retains extracted
artifacts for 30 days; the release bundle asset remains until explicitly deleted.

If product source must change, use a new reviewed commit and release version.
An existing tag cannot adopt a newer workflow through ordinary `resume`.
For example, `v0.1.54` contains the read-only draft-import bug: rerunning or
resuming it still uses that workflow. The explicit `recover` path below can use
updated release tooling with original artifacts; it cannot repair faulty binaries.

`v0.1.55` imports successfully but its Windows CLI exits without running the
command because Bun's compiled `import.meta.main` check is false. Do not promote
that draft or bypass the Windows smoke failure. Releases containing the fix use
explicit standalone CLI entrypoints, recognize Windows compiled paths when
starting runtime CLI children, and invoke `npm.cmd` on Windows. Those source
changes require a new version; never replace the retained `v0.1.55` bundle or
rebuild its partially published packages.

For protected `main`, prepare the version and lockfile in a reviewed PR, merge
it, tag/push that exact commit through your
authorized process, then run `release -- resume <tag> --push` on that commit.
Tag push alone no longer starts publishing; the local command stages the bundle
before dispatching CI. It refuses to bypass branch protection.

## Recover v0.1.56 with updated diagnostics, without rebuilding

First commit and push the recovery tooling and `release.yml` changes to `main`.
Then use your clean, updated `main` checkout on the Apple Silicon Mac, rather
than checking out the old release tag. The tooling must exactly match remote
`main`; `recover` refuses local-only or uncommitted tooling.

The following command only validates original source, the retained bundle and
macOS smoke receipt, and public npm integrity. It does not build, execute smoke
tests, publish packages, change npm channels or GitHub releases, or dispatch CI:

```sh copy Copy Recovery Validation
git switch main
git pull --ff-only
git fetch origin --tags
bun run release -- recover v0.1.56 \
  --bundle-sha256 23299ca501ba42e4d5ea338b65bc5a24b4990d5afa7ba64b01775f6154aca8cf \
  --dry-run
```

Recovery compares the archive in `dist/releases/v0.1.56/` with the pinned digest
and GitHub's recorded digest. Matching digests avoid a bundle download. If local
bytes were lost, it downloads the retained bundle into scratch storage; if
GitHub has no digest, it downloads a comparison copy. Missing artifacts, changed
bytes, a different source commit, stale smoke evidence, or conflicting npm
integrity stop recovery before publication. It never changes the original bundle,
source tag, or existing package versions. The macOS package must already be public
with matching integrity; recovery will not republish it.

When you are ready to publish the remaining packages, ensure `NODE_AUTH_TOKEN`
is still available for final local macOS channel promotion, then run:

```sh copy Copy Recovery Command
bun run release -- recover v0.1.56 \
  --bundle-sha256 23299ca501ba42e4d5ea338b65bc5a24b4990d5afa7ba64b01775f6154aca8cf \
  --push
```

This reruns the retained native Mac smoke tests without rebuilding, then dispatches
the reviewed `main` workflow with the original tag, exact bundle digest, and
tooling commit pinned separately. GitHub reruns Linux/Windows smoke tests and
publishes only missing, CI-managed packages via OIDC. Existing versions must
match the retained tarballs. The command waits for that specific workflow, tag,
and digest to succeed before using your local token to promote macOS. Keep it
running. Retry the same `recover` command after resolving a reported failure;
do not bump the version, rebuild, or rerun the old tagged workflow for diagnostics.

npm failures now print allowlisted error codes, HTTP status numbers, and static
recovery advice without exposing raw npm output or credentials. A safe JSON
report remains under `.amp/in/orb-backup/npm-diagnostics/`; failed CI publish jobs
also upload `npm-failure-diagnostics` for 14 days. Successful publish calls print
an acceptance message, followed by a separate public-visibility/integrity check.
Acceptance does not guarantee immediate public availability.

- Authentication/permission errors require checking the relevant token or npm
  trusted publisher. Token presence or `npm whoami` alone does not prove write access.
- A staged-version conflict means npm already holds the version. Inspect npm's
  staged/review status and public registry metadata before retrying. Approve a
  stage only after verifying it matches the retained package; never remove or
  replace it blindly.
- If npm accepted a package but it remains absent publicly, wait for registry
  review or required approval. If it remains stuck, contact npm support. The old
  CI error cannot be recovered retroactively because that run discarded stderr;
  the next attempt will distinguish recognized npm failures safely.

## Build without publishing

Ordinary local CLI builds need no release credential:

```sh copy Copy Build Commands
bun run cli:build
bun packages/cli/dist/adaptive-agent.js --version
```

To check all four platform packages without publishing:

```sh copy Copy Packaging Commands
./scripts/build-release-assets.sh
./scripts/build-npm-packages.sh
bun scripts/publish-npm-packages.ts --prepare
bun scripts/publish-npm-packages.ts --validate
bun scripts/smoke-release.ts
bun scripts/smoke-release.ts --npm
```

These standalone scripts use `dist/release`, `dist/npm`, and `dist/npm-tarballs`;
the first two are recreated. They are separate from per-version release staging.
Smoke tests execute only the current supported platform. Authentication checks
can reject missing/expired credentials, but only an actual npm publish proves
package write permission. Never use a live release as a dry-run test.
