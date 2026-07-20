# Generated-code execution: isolation seam and security-review handoff

Companion note to `generated-code-sandbox.ts`. It records what the seam
guarantees today, what a real backend must satisfy, and the review that has to
happen before LessonPlay offers hosted, public generation.

## Why this seam exists

Publishing a generated game **executes generated code twice**:

1. `learn-loop-solvability-worker.mjs` — the fail-closed publish gate SSR-loads
   the generated entry module through Vite, which evaluates it.
2. `learn-loop-bundler-worker.mjs` — the Vite build evaluates generated modules
   again while bundling.

Both are untrusted inputs: a generated file can be malicious or
prompt-injected. Since #104 both call sites go through exactly one interface,
`SandboxAdapter`, so the isolation mechanism is a single swap and the gate and
bundler never touch process APIs. There is now exactly one `execFile` call in
`my-app/lib`, and it lives inside the adapter.

## The contract

`SandboxLimits` is the policy as data. An adapter is handed the policy and
either enforces it or declares — in `guarantees` — that it does not:

| Property | Field |
| :-- | :-- |
| No secrets in the environment | `environmentAllowlist` (allowlist, never `process.env`) |
| Read-only filesystem except a temp build dir | `filesystem.readOnly` / `filesystem.writablePaths` |
| Network disabled | `network` |
| CPU / memory / process / time limits | `maxCpuCores`, `maxMemoryMb`, `maxProcesses`, `timeoutMs` |
| Restricted imports | `imports` |
| Output-size cap | `maxOutputBytes` |
| Guaranteed teardown | `guarantees['temp-dir-cleanup']`, `guarantees['descendant-teardown']` |

`run()` always **resolves to a structured result** — it never throws vendor
internals. A failure carries a `SandboxFailureKind` plus a `reason` that is
contractually safe to show a caller or an agent: no host paths, no environment,
no stack traces. `sandboxFailureSummary()` is the only approved way to render
one.

## What is actually enforced today

The default backend, `createLocalChildProcessSandbox`, is a plain Node child
process. **It is not isolation.** Honestly stated:

Enforced in-process today:

- **Time limit** — `execFile` timeout, `SIGKILL`.
- **Output-size cap** — `maxBuffer`; a flood is a structured `output-limit`
  failure.
- **No secrets in the environment** — the child gets a freshly built allowlist
  environment (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `NODE_ENV`), never a
  copy of `process.env`. Storage tokens, database URLs and model API keys are
  structurally absent. (macOS re-injects `__CF_USER_TEXT_ENCODING` itself.)
- **Only the declared payload crosses the boundary** — one JSON argument, no
  handles, no closures, no ambient config.
- **Temp build directory cleanup** — the caller removes it in a `finally`.
- **Safe error reporting** — limit breaches never surface stderr, paths, or
  signals.

**Not** enforced today, and the reason the local backend must never be used for
hosted public generation:

- Network is **not** blocked — the child can reach the internet and the local
  network.
- The filesystem is **not** read-only — the child can read and write anything
  the app user can, including the repository and `~/.aws`-style credentials.
- Memory, CPU and process-count limits are **not** enforced.
- Imports are **not** restricted — anything resolvable is importable.
- Descendant teardown is **not** guaranteed — a grandchild can outlive the kill.

The adapter reports this as `isolated: false` with a per-property `guarantees`
map, and a test asserts it, so the gap cannot quietly be forgotten.

## Candidate real backends

Not to be hand-rolled. Two established options, chosen at implementation time:

- **E2B / Firecracker microVMs** — hardware-level isolation per execution, a
  documented limits API (vCPU, memory, timeout), and disposable environments.
  Strongest boundary; adds a vendor dependency and per-execution latency.
- **Vercel Sandbox** — Firecracker microVMs on the platform the app already
  deploys to, so the operational story and identity model match the rest of
  LessonPlay. Runtime/limit ceilings are the platform's.

Reference point: comparable products treat generated code as untrusted by
default — Cloudflare's vibesdk runs it in isolated Containers, E2B in
Firecracker microVMs — as a hard requirement before public hosting.

## What a real backend must satisfy

Before it may replace the local one:

1. `isolated: true`, with every `guarantees` key it claims actually true.
2. Egress denied by default; any allowance is an explicit, reviewed exception.
3. Root filesystem read-only; only `limits.filesystem.writablePaths` writable;
   the environment built from the backend's own base image plus the declared
   payload — no host variables at all (the allowlist should shrink to nothing).
4. Enforced CPU, memory, process and wall-clock limits, with `memory-limit` and
   `process-limit` surfaced as those failure kinds rather than a generic crash.
5. Guaranteed teardown of the environment and every descendant process,
   including on parent crash.
6. Failure reasons free of vendor internals, request ids, and host paths.

## Required security review — handoff

**A security-focused review of this seam is required before hosted public
generation is enabled** (issue #104, user story 10). The review is not on the
adapter's code alone; it must cover:

- the chosen backend's configuration (network policy, filesystem mounts, image
  contents, limit enforcement, teardown), verified by integration checks against
  the real backend rather than unit tests;
- that no credential reachable by the app is reachable from inside an execution;
- that the artifact returned from the sandbox (`bundle.html`) is treated as
  untrusted data on the way back out;
- that the local child-process backend cannot be selected in a hosted
  environment.

Until that review has happened, LessonPlay's generation path is for **trusted
local development only**.
