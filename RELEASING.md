# Releasing AceSwarm

## Versions

- **One version for the whole repository**, in [semantic versioning](https://semver.org): `X.Y.Z`, or `X.Y.Z-rc.N` for a pre-release. The `version` in the root `package.json` is the source. `node scripts/release/set-version.ts X.Y.Z` writes it everywhere else the repository holds it: every workspace's `package.json` (and their dependencies on each other), `package-lock.json`, and the default of `ACESWARM_VERSION` in `compose.yaml`. A unit test fails when they disagree.
- **Parts only work with parts of the same version.** The images are the controller (with the UI, and the cleanup service), the transcoder, the network gateway (netgw) and the engine. `compose.yaml` tags every one of them with `ACESWARM_VERSION`, so a checkout of a release's tag runs that release's images. `main` keeps the version of the last release until the next release pull request.
- **What a version promises.** A new major version can need users to act when they update: a setting renamed or removed, a default that changes what happens, data an older version can't read. A new minor version adds features and settings that work without any change. A patch only fixes. Before 1.0.0, a new minor version may also need users to act.
- **Engines go on through an update.** `docker compose up -d` replaces AceSwarm's other containers, so streams stop for a short time and start again by themselves. An engine that runs goes on with its image until the controller replaces it with a new engine, and the next engine has the new release's. A release whose engines must not run next to its other parts says so in its notes, and to run `docker compose down` first.
- **Every image reports its version** in its `ACESWARM_VERSION` variable (the release's, `edge` for the builds of `main`, `dev` for any other build) and the commit it was built from in `ACESWARM_COMMIT`.

## Image tags

Every image is `ghcr.io/sergimn/aceswarm-<image>`, for linux/amd64 and linux/arm64.

| Tag           | Names                                               | Moves                                                |
| ------------- | --------------------------------------------------- | ---------------------------------------------------- |
| `X.Y.Z`       | the release X.Y.Z                                   | never                                                |
| `X.Y`         | the newest release of X.Y                           | with each patch of X.Y                               |
| `X`           | the newest release of major version X (not for `0`) | with each release of X, never for an older minor one |
| `latest`      | the newest release                                  | with each release that is the newest                 |
| `X.Y.Z-rc.N`  | that pre-release                                    | never; a pre-release moves no other tag              |
| `edge`        | the newest build of `main` (`ci.yml`)               | with every push to `main`                            |
| `sha-<short>` | the build of that commit of `main` (`sha-3450bf1`)  | never                                                |

Releases come from `main` only, so each one is newer than the last, and older lines get no fixes. The workflow still never moves `X.Y`, `X` or `latest` back to an older release, as long as a failed release is re-run whole (see [When a release fails](#when-a-release-fails)).

## Make a release

The owner decides the version and when. An agent prepares the notes and the release pull request with the `release` skill (`.claude/skills/release/`), whose `gather-prs.ts` lists the pull requests merged since the last release.

1. **Release pull request.** On a branch, run `node scripts/release/set-version.ts X.Y.Z` and add the release's notes to the top of [CHANGELOG.md](CHANGELOG.md), under `## X.Y.Z - YYYY-MM-DD`. A pre-release has a section of its own (`## X.Y.Z-rc.N`), which stays when the release's comes. The notes are for people who run AceSwarm: what is new, what changed, what was fixed, and what to do before updating. The pull request runs CI, E2E and a dry run of the Release workflow, whose summary shows the image tags and the release's text. It is reviewed and merged like every other.
2. **Check `main`.** CI and E2E of the merge commit are green. A dry run on `main` is optional: Actions, Release, "Run workflow".
3. **Tag the release pull request's merge commit**, "Release X.Y.Z (#N)", not whatever `main` has since. This publishes the release:

   ```sh
   git fetch origin main
   git tag -a vX.Y.Z -m "AceSwarm X.Y.Z" <merge commit>
   git push origin vX.Y.Z
   ```

   Only a pushed tag publishes. Running the workflow by hand is a dry run, even with a tag picked, and re-running a release never rebuilds an image that has the version already. Who may push `v*` tags is up to the repository's settings: a tag ruleset (Settings, Rules) can limit it to the owner.

4. **The Release workflow** (`.github/workflows/release.yml`) then checks that the tag is the version in the repository, that the commit is on `main` and that `CHANGELOG.md` has the release's notes. It builds every image with the version and pushes it under `X.Y.Z`, then, once all of them are there, gives them the release's other tags and creates the GitHub release: the notes, the images and how to update. A pre-release is marked as one.
5. **Check** the release page, and that a checkout of the tag pulls: `docker compose pull && docker compose --profile build pull engine`.

## When a release fails

- **The plan fails** (wrong version, no notes, a commit off `main`): nothing was published. Fix it on `main` through a pull request, delete the tag (`git push --delete origin vX.Y.Z` and `git tag -d vX.Y.Z`) and tag the new commit.
- **An image fails to build**: re-run all jobs (not only the failed ones: a new plan picks the tags from the releases there are now, and images already built are skipped). Images that were built keep their `X.Y.Z` tag; `X.Y`, `X`, `latest` and the GitHub release only come once every image is there. Once any image has `X.Y.Z`, never move the tag: a re-run refuses an image built from another commit. If the fix needs another commit, release `X.Y.Z+1`, whose notes then also carry X.Y.Z's (gather them with `--since` the last published release).
- **Giving the other tags or creating the GitHub release fails**: re-run all jobs, for the same reason: re-running only the failed job reuses the first plan, which could move `X.Y`, `X` or `latest` back if a newer release came out meanwhile. Images already built are skipped.
- **Once a release is published, its tag and images never change.** A mistake in it is fixed by a new patch release. Fixes reach a release only through `main`: there are no release branches.
- **The workflow warns** when the tagged commit is not "Release X.Y.Z (#N)": its notes and checks may not cover all of it.
