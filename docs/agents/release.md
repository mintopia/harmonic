# Releasing

Releases run on **release-please** (the decision and the npm trusted-publishing
binding are in `docs/adr/0013-release-automation-release-please.md` — read it
for the *why*). Conventional Commits since the last tag drive the version
(`feat` → minor, `fix` → patch, `!`/`BREAKING CHANGE` → major). This doc is the
operational *how*, plus the gotchas the config won't tell you.

## Cutting a release

release-please owns **`main`** (`target-branch: main` in `release.yml`); work
accrues on `develop`. To ship what's on `develop`:

1. Open a **`develop` → `main` PR** titled `Release version X.Y.Z` and merge it
   with a **merge commit** — never squash. Squashing collapses the Conventional
   Commits into one, so release-please can't compute the bump.
2. The push to `main` runs release-please, which opens a
   `chore(main): release X.Y.Z` PR on `main`.
3. Merge that PR. It tags `vX.Y.Z`, cuts the GitHub Release, and the gated
   `publish` job pushes to npm in the same run.
4. The `back-merge` job opens a `main` → `develop` PR and auto-merges it, so the
   version bump and CHANGELOG return to the working line with no manual step.
   Only touch it if the PR is left open (a conflict, or auto-merge is off) —
   then merge it yourself.

## Releasing only some fixes

Promoting `develop` ships everything on it. When `develop` holds work that is
not ready to release, confirm the scope with the maintainer first, then:

1. Branch from `main` and `git cherry-pick -x` only the wanted fixes.
2. Open a PR into `main`, merge it with a merge commit, and continue from step 2
   of "Cutting a release".
3. Expect the `back-merge` job to conflict where `develop` has moved on. Resolve
   it on a branch from `develop` and merge that by PR.

## Harness image

Each release also pushes `ghcr.io/mintopia/harmonic-harnesses:<version>`
(`publish-image` job, `.github/workflows/harness-image.yml`, ADR-0056). Harness
versions are pinned as `ARG`s in `docker/harnesses/Dockerfile`; bump them there
deliberately. CI verifies each Harness's version command and credential-scans
the image; the image must never contain credentials.

## Publishing a develop build

To publish the current `develop` as a prerelease: `gh workflow run release.yml --ref develop`.
It runs the CI matrix, then publishes `X.Y.(Z+1)-develop.<run>.g<sha>` to the
`develop` dist-tag; it never moves `latest`. Users install it with
`npm i @mintopia/harmonic@develop`. Self-upgrade only offers the newest stable
release in the running major (`src/upgrade/update-check.ts`), so existing
installs do not pick up prereleases or a new major.

## Gotchas

- **Let release-please own the version and the tag.** Never hand-edit
  `package.json` or `git tag` a release: a manually pushed tag does not publish
  (the OIDC publish is gated on release-please and bound to `release.yml` by
  name), and a hand-bumped version fights the manifest.
- **The release PR only recomputes on a `main` push.** Between releases it can
  sit stale — a merged `feat` on `develop` won't raise the proposed version from
  patch to minor until you promote. Don't trust the release PR's number until
  after a fresh promotion.
- **Check the changelog on the release PR.** release-please walks `main` by
  commit date and stops at the last release commit, so commits older than that
  release but only now promoted are left out. Add the missing entries to both
  `CHANGELOG.md` on the release branch and the PR body before merging.
- **`main` can't be fast-forwarded.** Each promotion lands a merge commit that
  `main` keeps and `develop` never sees, so `main` diverges — promote by PR,
  never `git push origin develop:main`. The `back-merge` job repairs the
  diverged release commit automatically; a stalled back-merge PR (required
  checks that a `GITHUB_TOKEN` PR never triggers) is the one case to merge by
  hand.
- **Don't bump the version on `develop` and then promote.** That separates the
  bump from the tag: release-please sees the manifest already advanced, treats
  that version as released, and skips ahead. Let the bump happen on `main`
  through release-please's own PR (step 2–3).
- **Regenerate the OpenAPI snapshot when a route or its schema changes**
  (`npm run docs:openapi`, commit `website/src/openapi.json`) — CI fails a stale
  snapshot. `info.version` rides on release-please's `extra-files`, so a plain
  regen never touches it.
- **`publish` needs the `test` job, which reruns the CI matrix on the release
  commit.** A flaky test on any Node line there blocks the publish even though
  the same code already passed CI on merge. Re-run just the failed job
  (`gh run rerun <run-id> --failed`) rather than re-cutting the release.

## Supported Node/npm

CI (`ci.yml`) runs the matrix `node: [22, 24, 26]`, each against its own
**bundled** npm — tests never install a different npm. The policy is
maintained Node LTS lines plus the upcoming LTS; see
`docs/adr/0043-supported-node-and-npm-versions.md` for the full rationale and
the drop/add schedule. `publish` only upgrades npm (currently to npm 11) for
the one step that needs it, Trusted Publishing, right before `npm publish` —
never for typecheck or tests.
