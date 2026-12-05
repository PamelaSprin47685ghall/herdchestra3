# Herdchestra 3

A zero-paraphrase multi-agent orchestrator for [OMP](https://github.com/can1357/oh-my-pi) built on the shared `todo://` whiteboard (`F / T / A / W` Dual-DAG + transitive YAML closures).

- **`F-xxx` (Fact)**: User inputs captured across all modes (TUI, RPC, Print, ACP) into `[Todo delta]` frames, mechanically requiring 100% non-whitespace verbatim coverage by root Todo `/key` slices.
- **`T-xxx` (Todo)**: Fine-grained Dual-DAG nodes (`key` justification + `value` acceptance criterion + `depend` unfinished prerequisites), written via field paths (`todo://new:<slug>/key`, `todo://T-001/status`) and rendered as YAML.
- **`A-xxx` (Assumption)**: Worker standard task completion outputs and mid-run `todo_side` findings delivered to Steward for critical verification before Steward marks `status = done`.
- **`W-xxx` (Worker)**: Warm-resumable execution slots dispatched purely by entity ID arrays (`todo_dispatch`, `todo_resurrect`, `todo_cancel`), receiving full or incremental YAML transitive closures with zero free-text paraphrasing.

## Packages

| Package | Path | Role |
| --- | --- | --- |
| `herdchestra3` | `src/` | Host-free core: `TodoStation`, F/T/A/W Dual-DAG domain, closure compiler, and tickets (`createEngine`). |
| `herdchestra3-host-omp` | `host-omp/` | OMP extension: `todo://` virtual field router, universal `input` Fact bridge, official `.jsonl` journal, Worker runner, and per-path write lock. |
| `herdchestra3-host-omp-ui` | `host-omp-ui/` | OMP extension: F/T/A/W Whiteboard web UI, session manager, and terminal fence. |

Design rules (Ticket Station Method, package boundaries) are in `AGENTS.md`.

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
