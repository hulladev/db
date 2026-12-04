# Releasing @hulla/db

## Contributor workflow

From the repository root, run `bun run changeset`, choose the affected package and
patch/minor/major severity, describe the user-visible change, and commit the changeset
with the implementation. Do not edit versions by hand.

All public packages in this repository form one fixed release family. A changeset for any member bumps and publishes every member at the same version. Private tooling and examples are excluded.

On `main`, `release.yml` opens or updates a release PR. It runs
`bun run version:packages`, updating package manifests, family dependency/peer ranges,
changelogs, the lockfile and `.changeset/release-plan.json`. The plan is the explicit
publication boundary: an unprepared checkout never publishes just because a package
is missing from npm. Review and merge that PR to release.

The next run checks sources and packs artifacts. Managed PostgreSQL assets use a
GitHub prerelease named for the PostgreSQL version and build revision, such as
`postgresql-18.6-r1`. The workflow publishes a build once and verifies the public
manifest and archives before publishing the npm packages. Later SDK releases
reuse those same assets until the PostgreSQL build revision changes.
npm publication waits at the `npm` environment.
Approve that job once for the whole repository release. npm authenticates the workflow
using OIDC; there are no per-package mobile prompts or stored npm publishing tokens.
Versions come from the reviewed `package.json` files. Stable releases use `latest`.

After publication, a fresh consumer installs the exact registry versions using an
empty cache. Verification checks archive integrity, declared entrypoints, types-file
presence and selected runtime imports. It does not replace the repository's behavioral
and type tests.

After npm consumer verification, the workflow creates an immutable Git tag pointing to
the verified source commit. Tags keep schema and registry URLs reproducible. This step
does not create a GitHub Release; announcements remain a separate opt-in step.

## GitHub announcements are disabled

The managed PostgreSQL prerelease hosts the CLI's platform downloads. A stable
GitHub Release for the npm family requires an explicit opt-in.
Both the announcement job and its script require an explicit
`PUBLISH_GITHUB_RELEASES=true` opt-in. Leave that repository variable unset while
reviewing documentation and improving the packages.

When you are ready to announce future releases, set **Settings → Secrets and variables →
Actions → Variables → `PUBLISH_GITHUB_RELEASES`** to **`true`**. Eligible release runs
can then create one GitHub Release, `v<version>`, for the whole family after npm
verification. GitHub release subscribers may receive notifications at that point.
Enabling announcements is separate from enabling npm publishing.

Completed npm versions are detected from npm, so withholding GitHub announcements
does not cause every push to republish. Manual workflow runs remain available to
retry a failed publication or consumer verification.

## One-time activation

1. Merge the workflow and enable GitHub Actions to create pull requests in the
   repository's Actions settings.
2. Create a GitHub environment named **`npm`**. Configure required reviewers if one
   approval per release is desired and restrict deployment branches to **`main`**.
   Merely declaring the environment in YAML does not configure reviewers.
3. In **each package's npm Settings → Trusted publishing**, add:
   - GitHub owner: **`hulladev`**
   - Repository: **`db`**
   - Workflow filename: **`release.yml`** (no path)
   - Environment: **`npm`**
   - Allowed action: **direct `npm publish`**
4. For a new package name, the workflow stops before uploading the family. Download
   that run's `npm-release` artifact and publish the indicated archive with an
   authenticated npm maintainer account, then rerun the failed job. It verifies
   and skips the identical archive. Configure trusted publishing before the next
   release. A new trusted publisher must complete its first publication within
   two days of setup.
5. Optionally set **`RELEASE_PR_TOKEN`** to a GitHub App installation token delivered
   by your automation, or an appropriately scoped GitHub token. Without it the action
   uses `GITHUB_TOKEN`; PRs it creates do not automatically trigger other PR workflows.
   Arrange validation of the release PR before merging (or use an App for this flow).
   This token is for GitHub PRs, never npm publication.
6. Remove obsolete `NPM_TOKEN` secrets after a successful OIDC release.

Package settings to configure:

- `@hulla/db-better-auth`
- `@hulla/db`
- `@hulla/db-cli`
- `@hulla/db-d1`
- `@hulla/db-postgres`
- `@hulla/db-postgres-darwin-arm64`
- `@hulla/db-postgres-linux-x64`
- `@hulla/db-sqlite`
- `@hulla/db-react`
- `@hulla/db-solid`
- `@hulla/db-studio`
- `@hulla/db-svelte`
- `@hulla/db-vue`

### First publication of the D1 provider

For the coordinated 0.5.0 release, download the **npm-release** artifact from the release run for the reviewed version commit. Locate the entry for `@hulla/db-d1` in its `manifest.json` and verify the archive's version and SHA-512 integrity against that entry. A maintainer with npm access to the `@hulla` scope publishes that exact tarball with `npm publish ./<archive-from-manifest> --access public`. Configure the D1 package's trusted publisher using the repository, workflow and environment above, then rerun the stopped publish job. The job checks the published digest before continuing with the rest of the family.

## Retry and diagnosis

Use **Actions → Release → Run workflow** on `main`, or rerun a failed job.
Dependency and peer packages publish before integrations. An existing version is
skipped only when its npm integrity matches the built archive; a conflicting version,
auth error, rate limit or registry outage fails explicitly. Reuse the original
`npm-release` artifact when retrying publication. Its managed PostgreSQL downloads
and npm archives must match the bytes already published.
When explicitly enabled, GitHub Release creation happens after consumer verification and is idempotent; retries do not create duplicate releases or notifications. There is no atomic
multi-package npm transaction: a failure may leave a partial publication, which the
next run resumes. No package is silently unpublished or overwritten.

Useful local checks (none publishes):

```sh
bun run test:release
bun run release:check:npm
node scripts/release.mjs mode
```

`bun run release:pack` requires a prepared release plan and built artifacts.
`bun run release` intentionally refuses interactive/local publication; use Actions.

References: [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/),
[Changesets fixed families](https://changesets.dev/guide/config#fixed),
[GitHub release notifications](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases).

## Native assets and Rust crates

The release workflow builds genuine Linux x64 and macOS ARM64 assets on their target hosts with the pinned Rust and Bun toolchains, preserving executable modes in tar archives. Existing `release:npm`, native verification, notice/license collection and staged npm packing remain authoritative. Rust crates keep their existing Cargo versions and release commands; this workflow does not publish to crates.io.
