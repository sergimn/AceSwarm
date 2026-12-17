---
name: real-engine-e2e
description: How AceSwarm's end-to-end tests run with real Acestream engines, and how to read them. Use whenever you start or read an E2E workflow run, decide whether an E2E failure is real, add or change a spec in e2e/tests, or check a real stream by hand.
---

# Real-engine E2E

`e2e/README.md` is the full reference, with diagrams of the runners, the mesh and most specs. This is the short version.

## 1. Rules

- **Real engines only.** No mock engine, no stubbed `getstream`, no fake peers. Tests make failures with real firewall rules, paused containers, stopped broadcasts and broadcasts that change their layout (`setDirectPathBlocked`, `setDirectLookupBlocked`, `setVpnServerUnreachable`, `setBroadcastBlocked`, `setBroadcastInput`, `setBroadcastLayout` in `e2e/tests/mesh.ts`).
- **The suite runs in CI only.** It needs seven machines joined by a mesh, so there is no local or single-machine run. `npm run check` covers typecheck, lint, format and unit tests, not E2E.
- **No stream loads in a cloud sandbox.** The engine starts and its API answers, but its peer-to-peer traffic doesn't get out, so `getstream` answers "failed to load content". That says nothing about the code. Streams play in CI and on the Testing environment.
- Never skip, disable or loosen a test to get green. `retries: 0` is on purpose: no test is run again. `openApp` only loads a page again, and says so.

## 2. Start a run

- Workflow **E2E** (`.github/workflows/e2e.yml`) runs on every pull request and on every push to `main`. A pull request needs nothing extra: push and read its run.
- For a branch without a pull request: Actions, E2E, "Run workflow", and pick the branch. From a session, that is `gh workflow run e2e.yml --ref <branch>`, or the GitHub tool `actions_run_trigger` with `method: run_workflow`, `workflow_id: e2e.yml` and `ref`. The workflow takes no inputs.
- A new run for the same pull request or branch cancels the one in progress.
- **Re-run all jobs, never only the failed one.** The runners only work together, and a single job would wait for runners that are gone. From a session: `gh run rerun <run id>` without `--failed`, or `actions_run_trigger` with `method: rerun_workflow_run`, never `rerun_failed_jobs`.
- **A run that stops at a runner's NAT re-runs by itself.** Workflow **E2E retry** (`.github/workflows/e2e-retry.yml`) re-runs all jobs of a run that has a failed "Find this runner's public UDP address" step, within about a minute (it waits for the reset, up to an hour, when GitHub's API rate limit is used up), up to 50 attempts per run. Don't re-run those by hand: wait for the next attempt. It re-runs nothing else.

## 3. Read a run

Seven jobs start together:

| Job                                         | Role                                                                                                                                                             | Tells you                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| WireGuard server                            | `wg`: the VPN server under test                                                                                                                                  | no AceSwarm result            |
| Dummy Acestream broadcast                   | `source`: fourteen real broadcasts (`bc1`-`bc14`) and the tracker                                                                                                | no AceSwarm result            |
| AceSwarm with real engines (Docker, part 1) | `stack-docker-1`: Docker on `ubuntu-26.04`, the first half of the suite (`e2e/parts.ts`), plays `bc1`-`bc3`                                                      | half of the result for Docker |
| AceSwarm with real engines (Docker, part 2) | `stack-docker-2`: Docker on `ubuntu-26.04`, the second half, `bc9`-`bc11`                                                                                        | the other half for Docker     |
| AceSwarm with real engines (Podman, part 1) | `stack-podman-1`: rootless Podman on `ubuntu-26.04`, the first half, `bc4`-`bc6`                                                                                 | half of the result for Podman |
| AceSwarm with real engines (Podman, part 2) | `stack-podman-2`: rootless Podman on `ubuntu-26.04`, the second half, `bc12`-`bc14`                                                                              | the other half for Podman     |
| AceSwarm with real engines (arm64)          | `stack-arm64`: Docker on `ubuntu-24.04-arm`, `bc7` and `bc8`, the `@arm64` cases of `standby.spec.ts`, then `arm64-disk-cache.spec.ts` and `engine-logs.spec.ts` | the arm64 checks              |

- The result is the **Run the tests** step of each x86_64 stack job: its half of the suite, about 25 minutes (before the split, the whole suite took 44 to 50). A runtime passes when both its halves do. Playwright stops at 60 minutes. The arm64 job has two such steps, and both have to pass: **Run the hot standby tests of the arm64 engine** (the cases of `standby.spec.ts` tagged `@arm64`, about five minutes; Playwright stops them at 15 and the step at 18) and **Run the arm64 tests** (a few minutes, with a limit of 25), which also runs when the first one failed. Once the stacks have joined the mesh, the stack jobs don't cancel each other (a stack that fails before joining cancels the whole run), and a change is validated only when every stack job is green.
- Specs run in file order with one worker (the files of the job's half only), and each starts from `resetStack`. Most are serial: after a test fails, the rest of that file is skipped, so read the first failure.
- A failed stack job uploads `e2e-results-<role>-<attempt>` (`stack-docker-1`, `stack-docker-2`, `stack-podman-1`, `stack-podman-2` or `stack-arm64`): the Playwright report, traces, videos and `e2e-stack.log` (every service and engine). When the arm64 job's hot standby step failed, what it left is in `playwright-report-standby/`, `test-results-standby/` and `e2e-stack-standby.log`, since the step after it writes over the usual ones. Each job's **Logs** step prints the mesh and its own side: the end of `e2e-stack.log`, the WireGuard server, or the tracker, ffmpeg and broadcast engines.
- **Stop AceSwarm** on the Podman job may print "rootless netns: kill network process: permission denied". That step is allowed to fail and is not a test failure.
- **Check that the stack left no engines** runs after it on every stack job and is a real result: it fails when `docker compose down` left an engine container, which the stack's `cleanup` service should have removed. It lists the ones it found.

## 4. Real failure or not

- **The same test fails on both x86_64 stack jobs that run it** (the Docker and the Podman job of its half). Real, as long as the `wg` and `source` jobs are healthy.
- **A test fails on one x86_64 stack job.** Often real and specific to that runtime (on Podman the fault rules go into Podman's network namespace, and rootless containers have no AppArmor profile of their own, so the host's profiles apply to them: `ubuntu-26.04` ships ones for `wg` and `pasta`). Re-run all jobs once. If it fails again, it is real. If it passes, report a flaky test with the links to both attempts, don't drop it.
- **A run is cancelled with no new run for the same branch.** A runner couldn't join the mesh and cancelled the run. Every job usually shows as cancelled, that one included, so find the jobs with a failed step up to "Join the mesh" (a cleanup step can also fail after the cancel, so ignore those). Between `wg` and `source` a failed hole punch fails on both ends, so there can be two: start with the one whose step failed first, and read it like the next point. If that step is "Find this runner's public UDP address", the next attempt starts by itself (section 2): the run's page shows the latest attempt, and the **E2E retry** run for each attempt says what it decided.
- **A step fails before the tests**: finding the public UDP address, "Join the mesh" ("no connectivity to …"), waiting for the profile or `broadcasts.json`, or `stack.sh check`. Usually infrastructure: re-run all jobs once (a run that stopped at finding the public UDP address re-runs by itself, section 2). It is real if the change touches what that step runs: anything in `e2e/`, the workflow, or for `stack.sh check` the gateway, `compose.yaml` and the netgw stage of the `Dockerfile`. If the same step fails again, compare with the latest E2E run on `main`: only a failure there too makes it an outage. When the wait for the profile or `broadcasts.json` fails, the cause is in the `wg` or `source` job: read its **Logs** step. "Build the images and start AceSwarm" is always suspect, because the change can break a build or a service's health check.
- **Every test times out waiting for "playing".** Read the `source` job's logs first: each engine should announce to the tracker and get its broadcast as a peer. If the announces are there, suspect the change. If they are missing, the engines couldn't resolve the broadcast through Acestream's lookup service, or couldn't get out at all. A change to the gateway, the engine image or the compose files does that too, since `stack.sh check` only pings from the gateway itself. Call it an outage only when E2E on `main` from the same time fails the same way.
- **Known old flake.** In `streams.spec.ts`, "exports the engine's place, its memory cache cap and estimated use, and the peers it uploads to" (until #83 without "place, its") sometimes saw one uploading peer where it expects none. #19 (`abf2f1e`) fixed the count. A pull request run tests the branch merged into `main`, so it has #19 whatever the branch is based on. Only a run from "Run workflow" or a push tests the branch alone: there, if `git merge-base --is-ancestor abf2f1e <the run's commit>` fails (fetch `main` first in a shallow clone), merge `main` and run again instead of investigating. In every other case a non-zero count is a finding: the test attaches "gateway flows of the engine".
- **A page load cut by Docker.** The Docker job has had one: a container that starts, restarts or is removed changes the host's network interfaces, and a page that loads a second or two later can lose its stylesheet to `net::ERR_NETWORK_CHANGED`, so it runs with no styles and what only the stylesheet hides stays on the screen. That is the most likely cause of `streams.spec.ts` "disables a stream, says how long ago it had video, and plays it again once enabled" failing once at `toBeHidden()` on the Restart button (run 44748258912, a second or two after the test before restarted the controller); it was not reproduced with a container restart. The specs open the page with `openApp`, which loads it again, so "the page was loaded again" in a log is no failure. It covers the page load only, not the requests the page makes after it. A spec that fails with "the page did not load whole in 3 tries" is real: read what it lists. It has only been seen on Docker, where the host's interfaces change; rootless Podman's containers have a network namespace of their own.

No other check is known to be flaky.

## 5. Add or change a spec

- Get broadcasts with `broadcasts(n)` from `e2e/tests/mesh.ts`. Their infohashes and content IDs are new in every run, each x86_64 stack runner has three of its own, and the arm64 one has two.
- Open the page with `openApp(page)` (`helpers.ts`), never `page.goto("/")`: it loads the page again when Docker's network changes cut the load (see section 4).
- Start from `resetStack(request)` (`e2e/tests/helpers.ts`) in `beforeAll`, and remove every fault the spec adds.
- Put a new spec file into one of the two halves in `e2e/parts.ts`, the shorter one (a unit test fails for a file in none or both); a spec stays in one file, since its cases depend on each other. Both x86_64 runtimes have to pass. The arm64 job runs its own specs (`arm64-disk-cache.spec.ts` and `engine-logs.spec.ts`) and the cases of `standby.spec.ts` tagged `{ tag: "@arm64" }`: tag a case only when it has to hold for the arm64 engine too, and keep it to that runner's two broadcasts. Use `docker` and `compose` from `helpers.ts` and the fault setters from `mesh.ts`, never iptables or the runtime directly: on Podman the rules go into another chain. Pause and unpause by container ID or name with `docker(...)`, because `compose unpause` finds nothing on Podman (see `paths.spec.ts`). Use `MESH.self`, not a literal address.
- Real engines are slow to start: `waitForPlaying` allows 180 s. Don't shorten a timeout to make a spec faster.
- Update the spec table and the order diagram in `e2e/README.md`.

## 6. Check a real stream by hand

The suite plays its own broadcasts. To check a public stream against one engine, on the Testing environment (if your session can't reach it, ask the maintainer to run the check):

```sh
ENGINE=http://127.0.0.1:6878 # the engine's HTTP API
curl -s -m 90 "$ENGINE/ace/getstream?infohash=<40 hex>&format=json&pid=manual-check" # or ?id=<content ID>
# good: {"response": {"playback_url": "...", "stat_url": "...", "command_url": "..."}, "error": null}
# A live stream never ends, so for the next command exit code 28 (timed out) is expected: read the byte count.
curl -L -m 90 -o /dev/null -w '%{size_download}\n' "<playback_url>"
curl -s "<command_url>?method=stop"
```

- **Content ID or infohash.** Both are 40 hex characters, and they are not interchangeable: `id=` takes a content ID, `infohash=` an infohash. The wrong one answers "failed to load content" in about 2 s, so try the other before you call a stream dead. AceSwarm does the same for a bare value: content ID first, then infohash. Once a stream has played, it keeps to the kind that worked when the engine can't load the content.
- **`playback_url` redirects.** Without `-L` you get about 100 bytes, which looks like a dead stream.
- **What healthy looks like.** Bytes within about 5 s, a burst of 9 to 16 MB, then 3 to 6 Mbit/s: tens of MB in 90 s. Give it the full 90 s.
- **Use an engine of your own**, never one that AceSwarm is playing the stream from. The engine goes by the last `getstream` for a content, so one without `allow_multiple_threads_reading=1` sets that content back to one reader, and stopping your session ends the stream's too (`docs/architecture.md`).
- **Control streams**, live when last checked on 2026-11-04: infohash `6d325cda6ed591647ef5e91edd043147bce8be30`, content ID `b146ee4b6e16c9df58e27bd02ffd6cea840ff212`. Public streams come and go, so check a control before you blame the code.
- **On the Testing environment**, ask before you start engines, run one or two at most, and never while another session is running its own.
