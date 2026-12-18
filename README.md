# omp-skill-doctor

![omp-skill-doctor](./assets/banner.svg)

Skill usage auditor, context-cost inspector, and safe auto-invoke cleanup (`/skill-doctor`) for **Oh My Pi (`omp` v19.3+ / v19.8+)** — built with an incremental JSONL session scanner, live usage hooks, comment-preserving `skills.manualSkills` config editing, `SKILL.md` frontmatter diagnostics, and an instant zero-LLM TUI overlay.

## Why?

Every loaded skill in `omp` injects its `- <name>: <description>` line into the `<skills>` system prompt on **every turn**. When you accumulate dozens or hundreds of skills across personal directories, `~/.agents/skills`, and plugins, unused skills silently burn thousands of tokens every turn.

`omp-skill-doctor` inspects your historical sessions and live usage, highlights skills that are never auto-invoked, and lets you safely mark them as manual-only—saving context window tokens while keeping `/skill:<name>` working whenever you want it.

## Features

- **Incremental Historical Backfill (`~/.omp/agent/sessions/**/*.jsonl`)**:
  - Tracks per-file byte offsets with fast substring pre-filtering (scans 1,000+ sessions in ~2s on first run, milliseconds on subsequent opens) with zero double-counting.
  - Separates **Auto** invocations (`read` tool calls on `skill://<name>` or direct `SKILL.md` paths) from **Manual** invocations (`/skill:<name>` `skill-prompt` messages), including collision-namespaced skills (`agents/caveman`).
- **Live Usage Tracking**:
  - Hooks `tool_result`, `message_end`, and `input` in real time and persists to `~/.omp/agent/skill-usage.json`.
- **Every-Turn vs. When-Invoked Token Accounting**:
  - Computes estimated `Every turn` system-prompt listing overhead (`—` when hidden, 0 tok/turn) alongside full `When invoked` `SKILL.md` size and total recoverable savings.
- **Frontmatter Health Diagnostics**:
  - Parse-checks `SKILL.md` YAML frontmatter to catch malformed YAML (which silently drops fields), empty descriptions, and oversized descriptions (`>600` chars).
- **Safe, Reversible Auto-Invoke Cleanup**:
  - **Default (`skills.manualSkills`)**: Comment-preserving YAML splice into `~/.omp/agent/config.yml` with `Bun.YAML.parse` round-trip verification and atomic temp-file rename, plus immediate `ctx.hideSkill()` / `ctx.unhideSkill()` in the running session (OMP v19.8+). Survives plugin updates and avoids strict Agent Plugins frontmatter rejection (`can1357/oh-my-pi#17568`).
  - **Optional Frontmatter Mode (`f` / `--frontmatter`)**: Toggles `disable-model-invocation: true` in user-owned `SKILL.md` files only, automatically protecting plugin/cache/Agent-Plugins packages.
- **Interactive `/skill-doctor` TUI Overlay**:
  - Instant, zero-LLM overlay with filter tabs (`All`, `Recommended`, `Unused`, `Stale`, `Active`, `Manual-Only`, `Issues`), sort cycling, live `/` search, single-skill `Space` toggle, and `a` bulk cleanup confirmation.

## Installation

Install from npm:

```bash
omp plugin install omp-skill-doctor
```

Or link a local checkout for development:

```bash
git clone https://github.com/tuandinh0801/omp-skill-doctor.git
omp plugin link ./omp-skill-doctor
```

Or load explicitly via CLI flag:

```bash
omp -e /path/to/omp-skill-doctor/extensions/skill-doctor.ts
```

## Slash Commands

| Command | Description |
|---|---|
| `/skill-doctor` | Open the interactive Skill Doctor TUI overlay (or print plain-text report in headless mode) |
| `/skill-doctor report` | Print a concise usage and context-cost summary |
| `/skill-doctor rescan` | Force a full rescan of `~/.omp/agent/sessions/**/*.jsonl` |
| `/skill-doctor apply [flags]` | Mark unused & manual-only-used skills in `skills.manualSkills` |
| `/skill-doctor disable <name>` | Mark a single skill manual-only (`skills.manualSkills` + live `hideSkill`) |
| `/skill-doctor enable <name>` | Re-enable auto-invocation for a skill (`skills.manualSkills` + live `unhideSkill`) |
| `/skill-doctor help` | Show command reference |

### `apply` Flags

- `--dry-run` — preview which skills would be marked manual-only without writing files
- `--include-stale` — also include skills idle for at least `--stale-days` days
- `--stale-days=<N>` — idle threshold in days (default: `30`)
- `--frontmatter` — write `disable-model-invocation: true` into user-owned `SKILL.md` files (plugin-managed skills automatically fall back to `skills.manualSkills`)

## TUI Keybindings

| Key | Action |
|---|---|
| `↑` / `↓` or `j` / `k` | Navigate skill list (`g` / `G` jump to top/bottom) |
| `Space` / `Enter` | Toggle `skills.manualSkills` (+ live `hideSkill`/`unhideSkill`) for selected skill |
| `a` | Bulk cleanup confirmation (`y` apply recommended, `s` include stale, `n`/`Esc` cancel) |
| `f` | Toggle `disable-model-invocation: true` in `SKILL.md` frontmatter (user-owned skills only) |
| `Tab` / `Shift+Tab` | Cycle filter: `All`, `Recommended`, `Unused`, `Stale`, `Active`, `Manual-Only`, `Issues` |
| `s` | Cycle sort: `Savings`, `Uses ↑`, `Uses ↓`, `Last Used`, `Name` |
| `/` | Live search by skill name, source, or path |
| `r` | Force full session rescan |
| `q` / `Esc` | Close overlay |

## Development

```bash
bun install
bun run typecheck
bun test tests/
```

## License

MIT
