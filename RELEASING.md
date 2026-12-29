# Building and releasing the CLI

The CLI version lives in `packages/cli/package.json`. Local bundles, compiled
binaries, npm manifests, and GitHub asset names use that version. GitHub Actions
requires the release tag to match it exactly. Normal builds never bump versions
or query npm.

Supported release targets are macOS Apple Silicon, Linux ARM64, Linux x64, and
Windows x64. Intel macOS is no longer built or published. Historical releases
remain available.

## Configure trusted publishing once

After these changes reach the default branch, sign in to npmjs.com as a package
maintainer. Open Settings > Trusted publishing for each package:

- `@adaptive-agent/cli`
- `@adaptive-agent/cli-darwin-arm64`
- `@adaptive-agent/cli-linux-arm64`
- `@adaptive-agent/cli-linux-x64`
- `@adaptive-agent/cli-win32-x64`

Choose GitHub Actions and enter these exact, case-sensitive values:

| Field | Value |
| --- | --- |
| Organization or user | `ugmurthy` |
| Repository | `adaptiveAgent` |
| Workflow filename | `release.yml` |
| Environment name | Leave blank |
| Allowed actions | Allow `npm publish` and `npm dist-tag` |

Do not select stage-only publishing: this workflow publishes and promotes the
tested packages directly. npm's staging approval flow is a different workflow.
New trusted publisher configurations currently require their first successful
publish within two days; configure them shortly before your first release. If a
configuration expires, recreate it before retrying.

Once all five packages are configured, record that setup in a GitHub repository
variable. This is an acknowledgement, not a credential or proof of publish rights:

```sh copy Copy Setup Command
gh variable set NPM_TRUSTED_PUBLISHING_READY --body true --repo ugmurthy/adaptiveAgent
```

GitHub Actions supplies short-lived OIDC credentials using `id-token: write`.
Neither `NODE_AUTH_TOKEN` nor `NPM_TOKEN` is needed. The workflow never reads the
old `NPM_TOKEN` secret, so its presence in GitHub does not interfere. Do not add
either token to the workflow environment. After a successful trusted release,
you can revoke unused npm write tokens and remove the unused GitHub secret.

The workflow pins Bun 1.3.10, Node 24.16.0, and npm 11.21.0. The npm version supports
both OIDC publishing and OIDC dist-tag promotion. Do not replace its OIDC check
with `npm whoami`: that command does not verify trusted publishing permissions.

See [npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers)
for permissions, expiry, and package settings.

## Build locally without release credentials

Use Bun and the repository's installed dependencies. On a fresh checkout, run
`bun install --frozen-lockfile` once. The build handles gateway protocol/client
prerequisites automatically:

```sh copy Copy Build Commands
bun run cli:build
bun packages/cli/dist/adaptive-agent.js --version
```

The manifest starts at `0.1.52`, matching the existing npm wrapper. A development
build also prints its commit and a `.dirty` marker for tracked local changes.
The version describes this source checkout; pull new release commits to update
it. Builds do not silently adopt whatever npm happens to call `latest`.

## Release with one explicit publishing command

Install GitHub CLI (`gh`) and sign in using `gh auth login` if needed. Commit and
merge the code you want to release, then start from a clean default branch that
exactly matches its remote. Your account must be allowed to push the release
commit and tag; the command does not bypass branch or tag protection.

If the default branch is protected, the preview still calculates the next
version, but `--push` refuses to bypass protection. Put that version in the CLI
manifest on a release branch, run `bun install --lockfile-only --ignore-scripts`,
and merge those two files through your normal reviewed PR. After pulling the
merged commit, tag that exact commit as `v<manifest-version>` and push the tag to
start the same guarded CI pipeline. This protected-branch path keeps the PR
approval step; the single-command path below applies to an unprotected branch.

Preview the release without changing files, Git refs, or remote state:

```sh copy Copy Release Preview
bun run release -- patch --dry-run
```

Start the release when the plan is correct:

```sh copy Copy Release Command
bun run release -- patch --push
```

`--push` explicitly authorizes this command to create a release commit and tag,
push both atomically, and trigger public publishing in GitHub Actions. Without
`--push`, the command only previews. `minor`, `major`, or an explicit version such
as `0.2.0-preview.1` can replace `patch`.

The command checks the repository, clean checkout, remote head, setup variable,
GitHub authentication, and published versions across all supported packages. It
increments above the highest known version, including partial npm publications.
It then runs release safeguards and boundary checks, updates the CLI manifest
and lockfile, builds and checks the local version, and creates the commit/tag.
No release-version environment variable or manual `git tag` step is needed.

With the initial registry state (`0.1.52` on npm and `v0.1.51` on GitHub), the next
patch is `0.1.53`. The command looks this up rather than hard-coding that number.
Do not attempt to republish the existing `0.1.52` artifacts from newer source.

Follow the run in [GitHub Actions](https://github.com/ugmurthy/adaptiveAgent/actions/workflows/release.yml).
The command returning successfully means publishing started, not that it finished.

## CI keeps incomplete releases away from latest

CI checks the tag, manifest, tools, OIDC availability, and setup acknowledgement
before cross-compiling. npm validates actual publisher authorization only when
publishing; a preflight or dry run cannot guarantee it.

The workflow tests release-critical behavior, builds once, checks every manifest
and checksum, and packs five exact npm tarballs. It retains those tarballs and
archives for 30 days. Native smoke jobs exercise the archives, bundled runtime,
and npm installation on all four supported OS/architecture combinations.

After those jobs succeed, CI stages a draft GitHub release and checks the uploaded
files. It publishes platform packages first under a release-specific temporary
npm tag, verifies their integrity, then publishes the wrapper. Only after all
five versions exist does it promote npm's `latest` (or `preview` for prereleases)
and publish the GitHub release that the installer discovers.

npm and GitHub cannot commit atomically. A failure during promotion can leave
their latest pointers temporarily different; resume the same release to finish.
CI refuses to overwrite conflicting npm versions or move npm's channel backward.

## Recover the same release instead of bumping again

If local validation fails before creating a commit, nothing is pushed. Inspect
any remaining CLI manifest/lockfile edits and undo only those release-preparation
edits before retrying. The command does not automatically discard working files.

If the initial atomic Git push fails, neither the remote branch nor tag is
updated. Keep the local release commit and tag. The command prints the exact
atomic push to retry after resolving permissions, branch protection, or a stale
remote. Do not force-push or move an existing release tag.

If CI fails before retaining a bundle and before publishing, fix the underlying
problem or rerun the build where appropriate. If CI has retained `release-bundle`,
use that run's numeric ID and the same tag to recover. For example, substitute
your actual values in this command:

```sh copy Copy Recovery Example
bun run release -- resume v0.1.53 --run-id 123456789 --push
```

Recovery checks that the run belongs to the release workflow and exact tag
commit, restores its artifacts, repeats smoke tests, and skips npm versions only
when their tarball integrity matches. It never rebuilds those tarballs or bumps
the version. A missing/expired artifact or conflicting published integrity stops
recovery; investigate before choosing a new release version.

If code must change to fix a failed build, use a new reviewed commit and release
version. Existing tags and npm versions are immutable. Configure all five npm
trusted publishers before setting the setup variable; if authorization fails,
check the repository/workflow spelling, allowed publish/dist-tag actions, and
publisher expiry before retrying.

For a local packaging check without publishing:

```sh copy Copy Packaging Commands
./scripts/build-release-assets.sh
./scripts/build-npm-packages.sh
bun scripts/publish-npm-packages.ts --prepare
bun scripts/publish-npm-packages.ts --validate
bun scripts/smoke-release.ts
bun scripts/smoke-release.ts --npm
```

Cross-compilation uses Bun's downloadable target runtimes and requires archive
tools (`tar`, `zip` or `ditto`, and `shasum` or `sha256sum`). Local smoke tests run
only the current supported platform. Packaging recreates `dist/release` and
`dist/npm`; never use them as the only copy of recovery artifacts.
