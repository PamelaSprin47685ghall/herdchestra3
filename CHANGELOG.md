# Changelog

## 4.5.0 - 2026-12-06

- Restore conditional OMP goal continuation: active external Workers and pending wake signals suppress automatic continuation, while quiet or explicitly paused sessions remain eligible.
- Remove Herdchestra end-of-turn automatic nudges and their persisted streak/limit state; unfinished-work feedback now comes from the `goal` tool result.
- Add regression coverage for external dispatch suppression, quiet continuation, scoped runtime restoration, and the absence of automatic end-of-turn prompts.


## 4.4.0 - 2026-12-05

- **`/goal` completion guard**: prevent Steward from closing `/goal` mode while the `todo://` whiteboard still has pending `T-xxx` Todos, uncovered `F-xxx` Facts, unacknowledged `A-xxx` Assumptions, or active `W-xxx` Workers; completing `goal` returns the concrete list of remaining items while keeping `/goal` mode active.
- **Explicit Steward self-dispatch (`model: "self"`)**: forbid skipping the dispatch flow—Steward must explicitly call `todo_dispatch({ todos, model: "self" })` before invoking execution tools (repository `read`/`write`/`edit`, shell, search/LSP, MCP) or marking a Todo `done`. Self-dispatched slots (`W-xxx` with `self: true`) run inline in Steward without spawning background subprocesses and automatically transition to `completed` once their Todos reach a terminal status.
- **Scoped persistent tool-result shake on `done`**: when a self-dispatched slot completes upon marking its Todo(s) `done`, all intermediate `toolResult` messages between the `todo_dispatch` call and the `done` write are shaken in-place across both `agent.state.messages` and `sessionManager` branch entries (bumping `omp.messageEstimateVersion`) and persisted to the session `.jsonl` via `sessionManager.rewriteEntries()`.

## 4.3.0 - 2026-12-05

- **Steward gains the full Worker toolset plus `goal`**: Steward inherits repository `read`/`edit`/`write`, shell, search/LSP, and configured MCP tools alongside `goal` and its `todo_*` orchestration tools (only conflicting native `todo`/`task` and Worker-only `todo_side` stay denied), so it can either dispatch parallel `W-xxx` Workers or self-assign and execute ready `T-xxx` Todos directly, always explicitly writing `todo://T-xxx/status` = `done` upon completion. Steward tool selection now preserves the session-level active tool inventory as its basis and keeps `todo_dispatch`/`todo_resurrect`/`todo_cancel`/`todo_ack` guaranteed whenever registered.
- **Single-pass ownership & decisive settlement**: Steward and Worker prompts reworked toward front-loaded rigor—crisp acceptance boundaries in `T-xxx` `/value`, one Worker pass owning execution and proof, and Steward settling `A-xxx` directly on concrete evidence instead of spinning up separate verification passes.
- **Serialized per-agent runs & resurrection safety**: overlapping runs on one `agentId` await the prior run before starting, and abort cleanup only releases/disposes the native session when no newer run (e.g. `todo_resurrect`) has claimed ownership, fixing resurrection losing its session to stale abort disposal.
- **Ready-frontier nudges**: non-interactive Steward is nudged when ready frontier Todos sit unattended (not only on unacked Assumptions), and nudge wakes now carry the frontier IDs themselves.

## 4.2.1 - 2026-12-05

- **Steward orchestration & communication guidance**: add engineering stance, parallel slicing and CPS forward-driving, evidence-led verification, clean-repository discipline, prose clarity, and focused `ask` guidance to Steward's system prompt.
- **Worker engineering discipline**: expand `todo-worker` system prompt with coherent-boundary reading, Chesterton's fence / poka-yoke, clean-break correctness, adversarial falsification, Bayesian candor, and forward `todo://` handoff rules, alongside updated render baseline and contract tests.

## 4.2.0 - 2026-12-05

- **Worker-only MCP tools**: Workers inherit configured MCP tools from OMP. Steward retains `todo://` access and coordination tools, but cannot call external MCP tools.
- **Less repeated context for Steward and Workers**: dispatch confirmations omit the closure already sent to the Worker; coverage nudges point to uncovered excerpts and the original Fact. When Chinese is enabled, resumed Workers receive the same turn-start reminder as new Workers.

## 4.1.0 - 2026-12-05

- **Standard OMP task completion for Workers**: remove Worker `goal` mode (`goalRuntime`, `armGoal` prompt duplication, infinite goal continuation nudges, and `TODO_TERMINAL` forced aborts), blacklist `goal` for Workers alongside `todo`, and preserve real subprocess startup/exit errors instead of masking them.
- **Orthogonal Assumption lifecycle**: turn standard Worker completion output directly into `A-xxx (kind: complete)`, suppress duplicate empty exit frames when all assigned Todos were already covered by `todo_side` in that epoch (scoping multi-Todo exits to uncovered Todos), and automatically acknowledge presented `A-xxx` items when resolved by Todo `done`/`blocked`, `/key` citation, or re-dispatch.
- **Reliable `Esc` user abort**: capture native abort across `AgentSession.prototype.abort` (strictly isolated to registered Steward sessions), Steward `message_end`/`agent_end` `stopReason: "aborted"`, and external `runHold` cancellation; abort active Workers to `paused`, fence in-flight wakes, clear queues, release `runHold`, and resume cleanly on the next real user prompt.

## 4.0.0 - 2026-12-05

- **Clean-break zero-paraphrase rewrite (`F / T / A / W` over `todo://`)**: remove the built-in `todo` tool, QA role/workflow (`kanban_verdict`, `in-review`), `SKILL.md` report deliverables, `.kanban/` disk storage, and `kanban://` directory listing; replace them with the field-addressed `todo://` shared whiteboard (`todo://F-xxx`, `todo://T-xxx/<field>`, `todo://A-xxx`, `todo://new:<slug>/<field>`) where YAML is strictly for read/closure rendering.
- **Universal user `Fact` (`F-xxx`) capture & verbatim coverage**: intercept user input across TUI, RPC, Print, and ACP via `input` hook + idempotent `AgentSession` submission bridge into `[Todo delta]` frames, persisted exclusively as `herdchestra3:state` custom entries on the official `.jsonl` session journal; enforce 100% non-whitespace verbatim `/key` coverage before user Facts can close.
- **Dual-DAG & Transitive Closure (`for` closure) dispatch**: support root verbatim `/key` Todos and derived `[F/T/A]` justification `/key` Todos alongside unfinished `/depend` edges with Ready Frontier delta notifications to Steward; replace free-text dispatch with ID-array tools (`todo_dispatch`, `todo_resurrect`, `todo_cancel`, `todo_ack`, `todo_side`) that deliver topological YAML closures to `W-xxx` Workers and Steward, and adapt `host-omp-ui` to the `F / T / A / W` whiteboard.

## 3.6.0 - 2026-12-04

- Remove default caps on `maxCards`, `maxRevisions`, `maxNudges`, and `maxResurrections`: card FSM, board codec, activation policy, and task runner (including `getMaxGoalNudges`) now default to unbounded, with per-field migration of legacy `board.json` entries off their old numeric caps.
- Render unbounded counts in the Kanban board UI, triage prompts, and status displays, and update AGENTS.md plus property/integration/unit regression tests for the removal.

## 3.5.1 - 2026-12-04

- Fix the cross-directory session resume numbering defect: engine, board storage, and K/T high-water counters now bind to the session's canonical project cwd instead of the process launch directory, ending K/T renumbering conflicts when omp is restarted in a different directory.
- Preserve numbering high-water marks when restoring damaged boards, tolerate restore edge cases (holes, on-disk residue), and close the async cross-cwd binding race in host activation and the UI kanban watcher/session adapter.
- Add cross-directory restore integration regression tests and extend host-omp-ui kanban tests.

## 3.5.0 - 2026-12-04

- Remove the 3-concurrency limit: running cards are now unbounded across the scheduler, activation policy, and card FSM, with legacy `board.json` entries (including partial `limitsOverride`) migrated off `maxConcurrent: 3`.
- Render unbounded slot counts in the Kanban board UI and status displays, and add property/integration regression tests for the removal.

## 3.4.1 - 2026-12-04

- Replicate the herdchestra-lite2 token statistics display 1:1: the native TUI now shows per-turn delta and session-total token counts in an always-visible widget above the editor, and the web UI shows live usage statistics in the top header.
- Fix token statistics silently disappearing: persist per-subsession usage increments via OMP 19.4.2 `model_usage`, isolate counters when switching sessions, and stop hiding the web usage container entirely on narrow screens.

## 3.4.0 - 2026-12-04

- Remove the per-turn generation cap so long-horizon card chains are no longer truncated by generation count.
- Make `model` and `qaModel` first-class out-of-band dispatch metadata on the same footing as `note`: resolve defaults once at spawn (`HERD_DEFAULT_MODEL` -> active Steward model -> `anthropic/claude-sonnet-4-6`, never `undefined` or `"default"`), keep DevOps/QA roles independent, preserve stored models across `qa-revise` and `kanban_resurrect`, stop injecting `note` into `SKILL.md`/worker prompts, and update Steward/tool guidance and UI protocol mirroring.

## 3.3.0

- Add the default-on `chinese` mechanism from herdchestra-lite2, with `/herd chinese [on|off|toggle|status]`, board persistence, `HERD_CHINESE` / `HERD_DISABLE_CHINESE` and legacy reminder environment precedence, dynamic Steward policy, per-turn reminders, and DevOps/QA prompt policy.
- Harden Mainline and `side` prompts across DevOps, Steward, OMP role policy, and `kanban_propose`: `side` is an expression channel where Steward decides dispatch, welcomes counter-intuitive core findings, and rejects duty-shirking and premature acceptance, audit, or duplicate QA proposals.

## 3.2.2

- Remove duplicated DevOps final reports from QA prompts.

## 3.2.1

- Integrate built-in Mainline and proactive side-channel collaboration into DevOps and Steward workflows.

## 3.2.0

- Move Kanban cards to file-backed skills with role directories and hierarchical skill access.
- Improve DevOps goal completion, QA recovery, chronicle ordering, and the Kanban UI.

## 3.1.4

- Require DevOps goal completion or drop before finishing a Kanban card; recover paused goals and nudge unfinished sessions.

## 3.1.3

- Enable goal-mode accountability for DevOps ticket sessions.

## 3.1.2

- Render long-text Kanban card changes as unified diff patches in board deltas and resume prompts.

## 3.1.1

- Refined Ticket Station boundaries across the core, OMP host, and web UI while preserving existing interfaces.
- Strengthened architecture checks for station effects and ticket wiring.

## 3.0.0

First release of Herdchestra 3, a rewrite of the Kanban orchestrator around the Ticket Station Method.

- Steward, Worker, and Verifier stages run as native OMP subprocesses with shared board state, a per-path write lock, and a single bash lock.
- Cards carry Guarded Commands and AI Manual Checks; the Verifier decides whether a card is done.
- Three packages: a host-free core, an OMP host extension, and a web UI extension with a session manager.
- Architecture ratchets enforce a synchronous station core, fire-and-forget tickets, package boundaries, and valid documentation paths.
- `bun run sync:dev` publishes a sanitized build and links it into the OMP plugin directory.
