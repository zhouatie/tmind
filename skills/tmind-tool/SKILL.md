---
name: tmind-tool
description: Manual-only skill — ONLY run when explicitly invoked by the user (e.g. /tmind-tool); never auto-trigger proactively. Dynamically discover, preflight, execute, and chain one or more installed tmind CLI plugins according to the user's natural-language intent (single tool, multi-step sequence, conditional branching, retries, or parallel runs), inheriting context across runs and syncing live progress to the tmind Web UI.
disable-model-invocation: true
---

# tmind CLI Plugin Runner & Ad-Hoc Orchestrator

> **Manual invocation only**: Do not trigger or load this workflow proactively. Execute this skill only when explicitly invoked by the user (such as `/tmind-tool`).

Drive **one or multiple** installed `tmind` CLI plugins according to the user's natural-language goal — whether running a single tool, chaining Tool A → agent inspection/edits/decisions → Tool B → Tool C, branching on results, or launching independent tools in parallel — all synchronized live with the tmind Web UI (`http://127.0.0.1:5456` or active server).

Never hardcode or assume plugin internals — always discover available plugins and parameter schemas dynamically from `tmind ctl tool`.

## 1. Discover Available Plugins & Decompose User Intent

1. Always know what plugins are installed when the user describes a multi-step intent or does not name exact plugin IDs:
   ```bash
   tmind ctl tool list --json
   ```
   *(Automatically discovers or silently starts `tmind --no-open` in the background.)*

2. If the user gave no task or plugin at all, present the runnable plugins (`runnable: true`) grouped concisely by category (`id`, `name`, `mode`, short `description`) and ask what they want to execute.

3. Otherwise, decompose the user's request into a clear **step plan**:
   - **Single-step**: invoke one plugin directly.
   - **Multi-step chain**: e.g. Tool A → inspect output / edit code / make judgment → Tool B (inheriting Tool A's `resolvedContext` & `cwd` via `--from-run <runIdA>`) → Tool C.
   - **Conditional / iterative**: e.g. run Tool A; if it fails or reports issues, diagnose/fix locally (or run a recovery plugin) and re-run; only proceed to Tool B once conditions are met.
   - **Parallel**: launch independent plugins with `--no-wait`, then wait on each `runId` with `tmind ctl tool wait <runId>`.
   - **Default working directory**: `$PWD` unless the user specifies another directory or an earlier plugin produces a new `cwd` (such as a worktree or target repo).

## 2. Preflight Plan (Zero Unnecessary Questions)

Before executing a step's plugin, run preflight planning to inspect its declared parameters, defaults, `visibleWhen` conditions, and underlying CLI availability:

```bash
tmind ctl tool plan "<tool>" --cwd "$PWD" --json
```

When chaining after an earlier plugin run `<prevRunId>`, pass `--from-run <prevRunId>` (repeatable) so the plan automatically inherits `resolvedContext` (`cwd`, `branch`, `repoRoot`, `treeViewFile`, etc.) and evaluates context fallbacks accurately:

```bash
tmind ctl tool plan "<tool>" --from-run <prevRunId> --json
```

1. **Map user intent to parameters (`visibleParams`)**:
   - If a select/multiselect field has `hasDynamicOptions: true` and you need live choices (e.g., devices, models, profiles), re-run with `--options`:
     ```bash
     tmind ctl tool plan "<tool>" --cwd "$PWD" --options --json
     ```
   - Map the user's intent and any upstream outputs onto `visibleParams`, then re-run `tmind ctl tool plan` with `--params '<json>'` (or repeatable `--param key=value`) to verify conditional required parameters (`missingParams`).

2. **Handle preflight findings cleanly**:
   - **Not found / ambiguous**: show the matching candidates from stderr and ask the user to clarify.
   - **`runnable: false`**: explain `unrunnableReason` (e.g., `mode=config` plugins are configured rather than run directly).
   - **`available: false`**: inform the user the underlying CLI is missing, show `tool.installCommand` if present, and ask whether to install it via `tmind tool install-cli <toolId>`.
   - **`missingParams` non-empty**: for upfront steps where the value cannot be derived from earlier steps, ask the user for **all** missing parameters in a single concise message. For downstream steps whose parameters depend on an upstream step's output, run the upstream step first and preflight the downstream step right before running it.
   - **`requiresConfirmation: true`** (high-impact plugins declaring confirm policy): unless the user explicitly confirmed that exact action and target in their prompt, pause right before that step, show its resolved parameters & `cwd`, and ask for confirmation.
   - **`ready: true`** (and no confirmation needed): **execute immediately without asking unnecessary confirmation**.

## 3. Execute, Chain Context & Interleave Agent Work

### Single or Sequential Step
```bash
tmind ctl tool run "<tool>" \
  --cwd "$PWD" \
  --params '<json>' \
  --timeout 300 \
  --format markdown
```

### Chaining Downstream Step from Upstream Run(s)
Pass `--from-run <prevRunId>` (repeatable when combining context from multiple earlier steps) and optional `--context '<json>'` overrides:
```bash
tmind ctl tool run "<nextTool>" \
  --from-run <prevRunId> \
  --params '<json>' \
  --timeout 300 \
  --format markdown
```
- `tmind ctl tool run` automatically inherits `resolvedContext` and `cwd` from `--from-run` (an explicit `--cwd` still takes priority if provided).
- Between any two plugin steps, perform whatever intermediate work the user asked for: inspect `outputTail` / `resolvedContext` / files, edit code, run local checks, evaluate conditions, or adjust parameters for the next plugin.

### Parallel Steps or Long-Running Launch Receipt
Start without blocking:
```bash
tmind ctl tool run "<tool>" --cwd "$PWD" --params '<json>' --no-wait
```
Record `runId` and `webUrl` (optionally share a brief launch receipt with the user), launch any sibling plugins, then wait for each run:
```bash
tmind ctl tool wait <runId> --timeout 180 --format markdown
```

## 4. Handle Execution Outcomes

Handle every step's returned `outcome`:

- **`timeout`**: the plugin is still running normally. Do **not** sleep/poll manually — optionally share a 1-line progress update (with `webUrl`) and call `tmind ctl tool wait <runId> --timeout 180 --format markdown` again.
- **`success`**: capture `runId`, `webUrl`, `resolvedContext`, `externalUrl` / `externalLinks`, `treeViewFile`, and `outputTail`. Proceed to the next planned step (passing `--from-run <runId>` when downstream plugins can reuse its context) or finish if all steps are complete.
- **`ready` (Daemon-Mode Plugin)**: the background service is up and ready (`pid`, `webUrl`). You can immediately proceed with downstream steps (such as tests against that service), and stop the daemon afterwards (`tmind ctl tool stop <runId>`) if the user's intent says to tear it down when finished — or leave it running and report `runId` + `webUrl` if they want it kept alive.
- **`waiting`**: inspect `waitingReason`, `handoffInstruction`, `externalUrl`, and `canFollowUp`.
  - If `canFollowUp: true` and the user's prompt already specifies what to do next (or after asking the user), continue with:
    ```bash
    tmind ctl tool follow-up <runId> --message "<instruction>" --timeout 180 --format markdown
    ```
  - Otherwise show the waiting prompt / `externalUrl` / `webUrl` clearly and wait for the user's reply.
- **`failed`**: inspect `exitCode`, `error`, and `outputTail` (use `tmind ctl tool logs <runId> --tail 300` if more context is needed). Follow the user's intent: if they asked for diagnosis/fix/retry or a fallback branch, diagnose and act accordingly; otherwise stop the chain cleanly, explain the root cause with `webUrl`, and propose next steps.
- **`stopped`**: report that the step was stopped (e.g. from the Web UI) with `webUrl` and do not blindly continue downstream steps without confirming.

## 5. Lifecycle Controls & Final Report

- **Follow-up**: `tmind ctl tool follow-up <runId> --message "<instruction>" --timeout 180 --format markdown`
- **Status / Logs**: `tmind ctl tool status <runId> --format markdown` / `tmind ctl tool logs <runId> --tail 300`
- **Stop active / daemon run**: `tmind ctl tool stop <runId>`
- **Cleanup created resources**: `tmind ctl tool cleanup <runId>` *(never pass `--force` without explicit user confirmation if cleanup reports `needsForce: true`)*

When all steps finish, present a concise summary covering:
- Overall result against the user's intent
- Each executed plugin step with its status, key outputs / artifacts / links, and clickable tmind Web UI link (`webUrl`)
- Any background daemons still running or cleanable resources remaining
