# Herdchestra 3

A Kanban orchestrator for [OMP](https://github.com/can1357/oh-my-pi). A Steward agent turns triage items into todo cards. DevOps owns each card’s delivery, and QA independently checks cards that require review. Both run in isolated task sessions. Cards carry Guarded Commands and AI Manual Checks.

## Packages

| Package | Path | Role |
| --- | --- | --- |
| `herdchestra3` | `src/` | Host-free core: the engine, board station, and tickets (`createEngine`). |
| `herdchestra3-host-omp` | `host-omp/` | OMP extension: native task runner, per-path write lock, role tool gate, `/kanban` commands. |
| `herdchestra3-host-omp-ui` | `host-omp-ui/` | OMP extension: Kanban web UI, session manager, and terminal fence. |

Design rules (Ticket Station Method, package boundaries) are in `AGENTS.md`.

## Dispatch Metadata

`kanban_triage_apply` accepts out-of-band dispatch metadata alongside each card's contract:

- `model` / `qaModel` (per emitted card): explicit DevOps and QA models, stored on the card alongside `title`, `gen`, `scope`, `estimatedMinutes`, and `note`, and honored directly at activation/spawn (fresh dispatch, `qa-revise`, and `kanban_resurrect`). Absent values resolve once at spawn in order: `HERD_DEFAULT_MODEL` → active Steward model (`provider/id`) → `anthropic/claude-sonnet-4-6` (never `undefined`, empty, or `"default"`). Never encode model selection in card prose or `note`.
- `note` (dispatch-level): board/human-facing rationale persisted on the card record and mirrored to the UI, never injected verbatim into worker prompts.

## Development

```sh
bun install
bun run lint        # eslint
bun run build:ui    # build host-omp-ui/web/dist
bun run test:gate   # architecture and property ratchets
bun test tests      # full suite
```

## Publishing a local build

`bun run sync:dev` copies the sanitized packages and the built web UI to `~/public/herdchestra3` and links `~/.omp/plugins/node_modules/herdchestra3` to it. Run `bun run build:ui` first. Pass `--check` to report drift without writing, `--publish-dir <dir>` and `--link-path <path>` to choose other locations, or `--no-link` to skip the plugin link. Restart OMP afterwards.

## License

See `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES`.
