# Development

You need Node.js 26.13 or later and Docker.

```sh
npm ci
npm run check            # typecheck, lint, format check, unit tests
pipx install pre-commit && pre-commit install
```

- **End-to-end tests use real engines, no mocks.** They run on seven GitHub runners: five of them run AceSwarm with real Acestream engines (the suite is split in two halves, each on its own runner for Docker and for Podman, plus the arm64 runner), one makes real broadcasts of dummy streams, and one is a real WireGuard server. They run on every pull request, and on any branch with "Run workflow" in the E2E workflow. They don't run on one machine. See [e2e/README.md](../e2e/README.md), which also has diagrams.
- **Unit tests use small fakes** (Docker client, iptables, clock) to test logic without Docker.
- **Releases.** One version for the whole repository, in `package.json`. A pushed tag `vX.Y.Z` builds and publishes every image with it and creates the GitHub release: see [RELEASING.md](../RELEASING.md). `main`'s images are `edge`.
- **Dependencies.** Renovate keeps dependencies current and waits until a release is 30 days old. A lock file refresh gets the same limit through npm, and a new digest of a Docker Hub tag is aged from the day the tag was pushed. A digest that Renovate cannot date stays held: one of a tag such as `latest`, or from a registry such as GHCR, which has the x86_64 Acestream engine. So does a new digest of a GitHub Action. TypeScript stays on 6.0 until typescript-eslint supports newer versions. npm is the one that comes with Node.js: `packageManager` in package.json names it, Renovate updates both in the same pull request, and CI fails when they differ. A new Node.js major needs a hand: change the major in the `nodejs-npm` list in renovate.json too, and set `packageManager`.
