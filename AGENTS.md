# Herdchestra 3 — Engineering & Architecture Contract

## 1. Ticket Station Method (Hard Rules)

Every subsystem in `herdchestra3` follows the Ticket Station Method:

- **Station (`src/station/**`, `host-omp-ui/src/station/**`, `host-omp-ui/src/manager/station.mjs`)**:
  - Rich aggregate root owning state invariants and pure synchronous decisions.
  - **Every method MUST be a plain synchronous function (`async`/`await`/`for await` statically forbidden by ESLint).**
  - Strict 3-phase structure: **Compute (pure domain) → Commit (atomic state mutation + revision/epoch bump) → Tail-Dispatch (invoke ticket capability at the tail)**.
  - Stations never import sibling stations or hold an in-flight ticket table. `TodoStation` running slots are domain resource and cooperative-cancellation handles, not a ticket ledger.
- **Pure domain**: domain modules are synchronous deterministic computations. Inject clocks and other capabilities; never read ambient time, timers, environment, randomness or filesystem. Domain does not depend on host, tickets or activation.
- **Host resource locks**: `WriteLock` serializes repository writes by canonical path and is not a station or ticket scheduler.
- **Static enforcement**: `eslint.config.mjs` and `tests/architecture/**` ratchet synchronous layers, package boundaries, domain effects and ticket entrypoints. The independent web application uses its own tooling and is ignored by root ESLint.
- **Ticket (`src/tickets/**`, `host-omp-ui/src/host/tickets/**`, `host-omp-ui/src/manager/tickets/**`)**:
  - Thin `async` coroutine — the ONLY place `await` is allowed.
  - Detached tickets MUST have a catch-all error boundary; result-bearing events return their ticket promise (or `Promise.all`) to the caller.
  - Core ticket factories must not retain cross-invocation scheduling state. Ticket-side `host-omp-ui/src/manager/tickets/waiter-registry.mjs` is a legitimate waiting boundary.
  - Tickets never mutate station fields directly; they return raw results + `epoch` to synchronous station reconciliation methods (never to `onXxx` event entrypoints).
- **Wiring (`src/engine.mjs`, `host-omp/src/activation/**`, `host-omp-ui/src/activation/**`)**:
  - Pure mechanical composition root: instantiate, inject single-hop capabilities, bind hooks/tools/commands. Zero domain branching.

## 2. Zero-Paraphrase `todo://` Whiteboard Paradigm (`F / T / A / W`)

- **Built-in `todo` tool removed; `todo://` shared whiteboard replaces `kanban://`**:
  - OMP's native `todo` tool and QA role/workflow are completely absent. No directory listing (`todo://` or `todo://index`) is permitted: if an agent does not know an ID, it is none of its business.
  - All state is persisted exclusively as `herdchestra3:state` custom entries on the root Steward session's official `.jsonl` journal (zero sidecar `.kanban/` directory; `/resume`, `/rewind`, and `/branch` stay natively consistent).
- **Four Entities (`F / T / A / W`)**:
  - **`F-xxx` (`Fact`, user-exclusive ground truth)**: Every real user submission across TUI, RPC, Print, and ACP modes is captured via the `input` hook + idempotent `AgentSession` submission bridge, persisted as `todo://F-xxx`, and rewritten into a `[Todo delta]` creation frame. Every non-whitespace character (`/\S/`) of `F-xxx` MUST be covered at least once by the exact verbatim `/key` of root `T-xxx` nodes; once 100% covered and all Todos in its forward deduction cone reach `done`, `F-xxx` automatically transitions to `done`.
  - **`T-xxx` (`Todo`, Dual-DAG node)**: Addressed by concrete plain-text field paths (`/key`, `/value`, `/depend`, `/status`, `/note`, `/source`) via `todo://T-xxx/<field>` or session-local parallel draft handles `todo://new:<slug>/<field>`. YAML (`read("todo://T-xxx")`) is strictly read-only rendering (`key: ...\nvalue: ...`).
    - **Justification DAG (`key`)**: Root Todos carry an exact verbatim substring of `F-xxx`; derived Todos carry an upstream ID array (`[F/T/A]`) without verbatim prose.
    - **Dependency DAG (`depend`)**: Tracks unfinished prerequisite `T-xxx` IDs. Whenever the Ready Frontier (`pending` Todos with empty unfinished `depend` and not in an active Worker) gains new items, delta IDs push to Steward.
  - **`A-xxx` (`Assumption`, Worker completion/side hypothesis)**: Workers never write prose report files. Standard Worker task completion, abnormal exits, and mid-run `todo_side({ todos, body })` calls emit `todo://A-xxx` Assumptions waking Steward (suppressing redundant exit frames when all assigned Todos were already covered by `todo_side` in that epoch). Assumptions can be cited directly in downstream `T-xxx` `/key` arrays without Steward paraphrasing and auto-acknowledge when resolved by Todo completion, `/key` citation, or re-dispatch; ONLY Steward can write `todo://T-xxx/status` = `done`.
  - **`W-xxx` (`Worker` execution slot)**: Steward dispatches via `todo_dispatch({ todos, model })`, resumes warm prefixes via `todo_resurrect({ id, todos, model? })`, and aborts via `todo_cancel({ id })`. Zero free-text instruction fields exist — receivers always receive the topological transitive closure ("for 闭包") rendered in block YAML.
- **Tool roles**: Steward holds all Worker tools (repository `read`/`write`/`edit`, shell/search/MCP) plus `goal` and its `todo_*` orchestration tools (excluding conflicting native `todo`, `task`, and Worker-only `todo_side`), so Steward can either dispatch parallel `W-xxx` Workers or explicitly self-dispatch via `todo_dispatch({ todos, model: "self" })` to execute ready `T-xxx` Todos directly (skipping `todo_dispatch` is forbidden); writing `todo://T-xxx/status` = `done` settles the self-dispatched slot and shakes intermediate tool results. Workers execute repository tasks with MCP tools, remain blocked from `goal`, `todo`, `task`, and Steward `todo_*` dispatch tools, and cannot modify `/status`.
- **Out-of-Band Model Metadata & Convergence**:
  - `model` travels strictly out-of-band on `todo_dispatch` / `todo_resurrect` (`worker.model` → `HERD_DEFAULT_MODEL` → Steward active `provider/id` → `anthropic/claude-sonnet-4-6`).
  - 3-state Steward wake machine (`IDLE` / `WAKING` / `ACTIVE`) + monotonic per-worker `epoch` fences guarantee zero lost wakeups and reject stale completions.

## 3. Package Boundaries

- `src/index.mjs` exports ONLY `export { createEngine } from "./engine.mjs";`.
- `src/**` never imports `host-omp`, `host-omp-ui`, or `@oh-my-pi/*`.
- `host-omp` imports `"herdchestra3"` by package name only (only `{ createEngine }`), never by relative path.
- `host-omp` and `host-omp-ui` are 100% orthogonal plugins and never import each other.
