# Generated-code execution: isolation seam and security-review handoff

Companion note to `generated-code-sandbox.ts`. It records what the seam
guarantees today, what a real backend must satisfy, and the review that has to
happen before LessonPlay offers hosted, public generation.

## Why this seam exists

Publishing a generated game **executes generated code twice**:

1. `learn-loop-extract-worker.mjs` — stage 1 of the publish gate SSR-loads the
   generated entry module through Vite, which evaluates it.
2. `learn-loop-bundler-worker.mjs` — the Vite build evaluates generated modules
   again while bundling.

A third execution, `learn-loop-judge-worker.mjs`, runs behind the same seam but
is deliberately **not** an untrusted one — see the next section.

Both untrusted executions take generated files as input, and a generated file
can be malicious or prompt-injected. Since #104 all call sites go through
exactly one interface, `SandboxAdapter`, so the isolation mechanism is a single
swap and the gate and bundler never touch process APIs. There is exactly one
`execFile` call in `my-app/lib`, and it lives inside the adapter.

## Evaluation domain vs judging domain

A sandbox answers "did this code run, and did it stay inside its budget". It
cannot answer "is this game publishable", because inside the box the generated
module owns the process: its stdout, its stderr, its exit code. A publish gate
that SSR-loads a draft and then reports its verdict on that same process' stdout
is asking the defendant to write the verdict — and a three-line entry file was
enough to forge a pass. A vendor microVM does not fix this: the payload would
forge its own stdout inside the microVM too.

So the gate is split across two executions that never share a realm:

- **extraction** (`learn-loop-extract-worker.mjs`) evaluates the draft and has
  no verdict to give. It reports *observations* — entry found, load error,
  which exports are this kind's data, which are the other kind's — as inert
  JSON. It never loads a validator, and there is no `ok` field for it to set.
- **judging** (`learn-loop-judge-worker.mjs`) decides. Its Vite root is the app,
  the only module it resolves is `@learn-loop/core`, and the games it validates
  arrive as parsed data on stdin. No generated code has ever run in it, so the
  validators and the winnability solver run somewhere the draft cannot reach.

The structural decisions between the two stages — `entry-missing`,
`entry-load-failed`, `cross-kind`, `missing-export` — are made by the parent in
`learn-loop-bundler.ts`, from the observed data, re-applying the contract's own
shape predicates rather than trusting the extractor's classification.

Both workers seal their reports with a per-run HMAC key the parent mints and
delivers on **stdin** — see `gate-channel.mjs`. `payload` (argv) and `env` are
both readable by a generated module out of its own process; stdin is the one
channel a harness can drain and close *before* evaluating anything untrusted.
Hence `SandboxRequest.stdin`. An unsealed, forged, duplicated, replayed or
absent report is "not proven", which is a refusal.

The bundler worker reports the same way, and additionally seals a SHA-256 of the
artifact it wrote. Because `descendant-teardown` is `false` on the local
backend, a detached process spawned during the gate can outlive SIGKILL and
rewrite `bundle.html` inside the temp directory after the build finishes. The
parent re-hashes the file it actually reads: a swapped artifact fails the
comparison and is refused rather than published.

**Residual risk, not closed by this split.** The gate judges what the entry
module exports under SSR, and the bundle is built from the same sources in a
separate pass, so a draft that deliberately exports different data server-side
than it evaluates in a browser is still judged on the server-side value. And
because extraction is in-realm, a draft can in principle tamper with the
harness' view of its own exports (a heap-snapshot read of the signing key is the
extreme case). Both are contained by the same property: whatever data reaches
the judge is validated by the real validators, so the failure mode is "a draft
substitutes one game for another", never "a draft skips validation".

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
