# Herdchestra 3 — Engineering & Architecture Contract

## 1. Ticket Station Method (Hard Rules)

Every subsystem in `herdchestra3` follows the Ticket Station Method:

- **Station (`src/station/**`, `host-omp-ui/src/station/**`, `host-omp-ui/src/manager/station.mjs`)**:
  - Rich aggregate root owning state invariants and pure synchronous decisions.
  - **Every method MUST be a plain synchronous function (`async`/`await`/`for await` statically forbidden by ESLint).**
  - Strict 3-phase structure: **Compute (pure domain) → Commit (atomic state mutation + epoch bump) → Tail-Dispatch (invoke ticket capability at the tail)**.
  - Stations never import sibling stations or hold an in-flight ticket table. `BoardStation` running slots are domain resource and cooperative-cancellation handles, not a ticket ledger.
- **Pure domain**: domain modules are synchronous deterministic computations. Inject clocks and other capabilities; never read ambient time, timers, environment, randomness or filesystem. Domain does not depend on host, tickets or activation.
- **Host resource locks**: `WriteLock` serializes writes by canonical path and is not a station or ticket scheduler.
- **Static enforcement**: `eslint.config.mjs` and `tests/architecture/**` ratchet synchronous layers, package boundaries, domain effects and ticket entrypoints. The independent web application uses its own tooling and is ignored by root ESLint.
- **Ticket (`src/tickets/**`, `host-omp-ui/src/host/tickets/**`, `host-omp-ui/src/manager/tickets/**`)**:
  - Thin `async` coroutine — the ONLY place `await` is allowed.
  - Detached tickets MUST have a catch-all error boundary; result-bearing events return their ticket promise (or `Promise.all`) to the caller.
  - Core ticket factories must not retain cross-invocation scheduling state. Ticket-side `host-omp-ui/src/manager/tickets/waiter-registry.mjs` is a legitimate waiting boundary.
  - Tickets never mutate station fields directly; they return raw results + `epoch` to synchronous station reconciliation methods (never to `onXxx` event entrypoints).
- **Wiring (`src/engine.mjs`, `host-omp/src/activation/**`, `host-omp-ui/src/activation/**`)**:
  - Pure mechanical composition root: instantiate, inject single-hop capabilities, bind hooks/tools/commands. Zero domain branching.

## 2. Herdchestra 3 Core Paradigm

- **Steward = `flatMap: Triage* -> Todo*`**:
  - Steward (Root) has no local file, shell, or spawn tools. `read`, `edit`, and `write` accept only `kanban://` virtual board documents; peer boards are read-only. User messages arrive directly in Steward's turn (never duplicated into `triage`); Steward dispatches cards directly via `kanban_triage_apply({ emit })` and cancels via `kanban_cancel`. DevOps and QA agents read Kanban documents and request revisions via `kanban_propose`.
  - No `join`, no polling, no automatic `done` push. Every finished card communicates back strictly by emitting a `side-triage` (`report` or `blocker`). Steward consumes it with `emit: []` to acknowledge/dismiss, or emits `1..N` new `todo` cards.
  - No static DAG edges (`after`/`$ref`). Fan-in happens naturally when Steward sees the arriving `side-triage` reports and manually emits the next card.
- **Guarded Commands & AI Manual Checks**:
  - Every card declares explicit `guards` (when to finish directly, when to emit `side-triage`, when to `yield`) and `checks` (free-form AI manual verification scenarios).
- **CSP Deadlock & Livelock Freedom**:
  - Task dependency graph is empty by construction (zero cycles, zero dangling dependencies).
  - `WriteLock` serializes writes per canonical path for `edit`, `write`, `ast_edit`, `apply_patch`, and `manage_skill`. Disjoint writes can run concurrently; `bash` and `eval` are not locked.
  - Slot pool: terminal tools (`kanban_finish`, `kanban_verdict`) stop the subagent loop cleanly; `QA (2) > DEVOPS (1)` drains `in-review` first.
  - Well-founded variant $\mu = (\text{maxCards} - N, \text{maxGen} - g, \text{maxRevisions} - r, \text{maxNudges} - k) \in \mathbb{N}^4$ strictly decreases on internal transitions → guaranteed convergence.
  - 3-state Steward wake machine (`IDLE` / `WAKING` / `ACTIVE`) + `presented` flag + atomic `onStewardEnd` check → zero lost wakeups, zero idle spin.
  - Per-card monotonic `epoch` fence rejects all stale late calls after cancel/pause/timeout.

## 3. Package Boundaries

- `src/index.mjs` exports ONLY `export { createEngine } from "./engine.mjs";`.
- `src/**` never imports `host-omp`, `host-omp-ui`, or `@oh-my-pi/*`.
- `host-omp` imports `"herdchestra3"` by package name only (only `{ createEngine }`), never by relative path.
- `host-omp` and `host-omp-ui` are 100% orthogonal plugins and never import each other.
