---
name: tmind-pipeline
description: Manual-only skill — ONLY run when explicitly invoked by the user (e.g. /tmind-pipeline); never auto-trigger proactively. Launch a saved tmind workflow pipeline from the current project directory, attach the current agent session as its live external supervisor with a user-defined goal, sync real-time progress to the tmind Web UI, and drive diagnosis/recovery until the goal is achieved.
disable-model-invocation: true
---

# tmind Pipeline Runner & External Supervisor

> **Manual invocation only**: Do not trigger or load this workflow proactively. Execute this skill only when explicitly invoked by the user (such as `/tmind-pipeline`).

Run a saved `tmind` workflow against the current working directory (`$PWD`) while **this conversation itself** acts as the live supervisor — fully synchronized with the tmind Web UI (`http://127.0.0.1:5456` or active server).

## 1. Parse User Request

Extract from the user's message:
- **Workflow reference** (`<workflow>`): workflow name, unique substring, or ID.
- **Supervisor goal** (`<goal>`): what success looks like for this run.
- **Optional inputs / overrides / targets**: any explicit `--input key=value`, `--set node.param=value`, or `--target nodeId`.

If the user did not specify a workflow name:
```bash
tmind ctl workflows --json
```
Present the available workflows concisely and ask the user which pipeline to run and what the goal is.

## 2. Preflight Plan (Zero Unnecessary Questions)

Always run preflight planning first (it automatically discovers or silently starts `tmind --no-open` in the background, resolves the workflow, and binds `$PWD` to directory inputs/workspace entry nodes without modifying the blueprint):

```bash
tmind ctl plan "<workflow>" --cwd "$PWD" --json
```
Pass any user-supplied `--input key=value` or `--set node.param=value` flags.

- If the workflow name is ambiguous or not found, show the matching candidates from stderr and ask the user to clarify.
- If `ready` is `false` (`missingInputs` or `missingNodeParams` is non-empty): ask the user for **all** missing fields in a single concise message, then proceed.
- If `ready` is `true`: **start immediately without asking confirmation**.

## 3. Start Run & Attach as External Supervisor

```bash
tmind ctl start "<workflow>" \
  --cwd "$PWD" \
  --goal "<goal>" \
  --supervisor-mode external
```
Include any `--input`, `--set`, `--name`, or `--target` options collected in step 2.

Save from the JSON output:
- `workflowId`
- `runId`
- `supervisorId`
- `webUrl`

Immediately share a concise launch receipt with the user containing:
- Workflow & run name
- Working directory (`cwd`)
- Supervisor goal (note that this session is supervising)
- Clickable live dashboard link (`webUrl`)

## 4. Event-Driven Supervision Loop

Do **not** poll in a sleep loop. Always block using `tmind ctl supervisor wait`, which handles long-polling, heartbeat renewal, noise filtering, and automatic log collection in a single command:

```bash
tmind ctl supervisor wait <workflowId> <runId> \
  --supervisor <supervisorId> \
  --timeout 180 \
  --format markdown
```

Handle the returned `outcome`:

### A. `timeout`
The pipeline is still running normally. Keep the user updated only if helpful (one brief line) and immediately invoke `tmind ctl supervisor wait` again.

### B. `stopped`
The user paused or stopped the supervisor (for example from the tmind Web UI). Exit the supervision loop cleanly and inform the user that control has been handed over.

### C. `settled_healthy`
All scoped nodes are `success` or `ready` with zero failed/blocked test tree items.
1. Evaluate the final node states and outputs against the user's `goal`.
2. If the goal is achieved:
   ```bash
   tmind ctl supervisor report <workflowId> <runId> \
     --supervisor <supervisorId> \
     --status completed \
     --summary "<concise verification conclusion>"
   ```
   Then report a clear summary to the user (interventions taken, final status, and `webUrl`).
3. If the goal is not yet satisfied (e.g., an extra check or follow-up is needed), treat it as `action_needed` below.

### D. `action_needed`
An actionable trigger arrived (`node:failed`, `node:stalled`, `node:issues`, `node:waiting`, or `user_guidance` from the tmind Web UI).

1. **Report diagnosis immediately** so the tmind Web UI reflects your analysis in real time:
   ```bash
   tmind ctl supervisor report <workflowId> <runId> \
     --supervisor <supervisorId> \
     --status diagnosing \
     --node <nodeId> \
     --summary "<1-2 sentence root-cause diagnosis>"
   ```

2. **Choose the minimal, highest-leverage recovery action** (strict priority order):
   - **Priority 1 — Respect pipeline coding/session nodes**: If the failure is a code/test/build issue and an upstream or scoped node has `followUp=READY` (e.g., `caps=[code-edit,...]` or `agent-session`), dispatch a clear, self-contained fix instruction to that node instead of bypassing it:
     ```bash
     tmind ctl supervisor report <workflowId> <runId> \
       --supervisor <supervisorId> \
       --status acting \
       --kind action --action follow_up --increment-interventions \
       --node <devNodeId> \
       --summary "向「<nodeTitle>」派发修复任务" \
       --detail "<concise fix brief>"

     tmind ctl follow-up <workflowId> <runId> <devNodeId> \
       --supervisor <supervisorId> \
       --message "<complete structured fix prompt with failing test names, errors, file paths>" \
       --continue
     ```
     *(Omit `--continue` if you want to wait for the coding node first and then selectively rerun a specific downstream test node.)*
   - **Priority 2 — Direct local fix (fallback when no coding node exists)**: If no `followUp=READY` coding node exists in the pipeline, inspect and fix the code directly in the working directory using your local tools, report the fix, and rerun the affected node:
     ```bash
     tmind ctl supervisor report <workflowId> <runId> \
       --supervisor <supervisorId> \
       --status acting \
       --kind action --action note --increment-interventions \
       --node <failedNodeId> \
       --summary "<what was fixed locally>" \
       --detail "<files changed and why>"

     tmind ctl run <workflowId> <runId> <failedNodeId> \
       --cascade --supervisor <supervisorId>
     ```
   - **Selective tree rerun**: When a `treeView(selectable)` test node has specific failed leaf IDs, narrow the rerun before calling `tmind ctl run`:
     ```bash
     tmind ctl tree-select <workflowId> <runId> <testNodeId> --select "<id1,id2>"
     ```
   - **Daemon / service issues**: If downstream tests fail because an upstream `mode=daemon` service crashed or is unhealthy, fix the cause and restart the daemon node (`tmind ctl run <wf> <run> <daemonId> --cascade --supervisor <supId>`).
   - **Stalled nodes (`STALLED`)**: Inspect attached logs first. If making steady progress, report `--status watching` and continue waiting; if truly hung, run `tmind ctl stop <wf> <run> <nodeId>`, diagnose, and rerun.
   - **Supervisor Handoff nodes (`waiting(supervisor)` / `SUPERVISOR_HANDOFF`)**:
     - Never skip with `tmind ctl continue` before executing the node's `### Supervisor Handoff Instructions`!
     - Carry out all steps described in the instruction (prefer `tmind ctl invoke-tool <wf> <run> <toolId> --supervisor <supId> --node <nodeId> ...` for installed plugins so upstream context is inherited and progress is logged onto the node).
     - Once all requested steps succeed, mark the node done and pass results downstream:
       ```bash
       tmind ctl continue <workflowId> <runId> <nodeId> \
         --supervisor <supervisorId> \
         --summary "<concise summary of actions completed>" \
         --context '{"key":"value"}'
       ```
   - **Waiting nodes**:
     - If marked `HUMAN_GATE_ONLY`: **never** call `tmind ctl continue` automatically. Escalate to the user instead.
     - Otherwise (non-handoff waiting nodes), advance with `tmind ctl continue <wf> <run> <nodeId> --supervisor <supId>` or send follow-up input as appropriate.
   - **On-demand CLI plugin invocation (without adding canvas nodes)**: For edge/closing steps (such as committing or pushing a specific sub-repo inside a multi-repo workspace), query available installed plugins and invoke them directly with `--cwd` and `--params`:
     ```bash
     tmind ctl supervisor tools <workflowId> <runId> --supervisor <supervisorId>
     tmind ctl invoke-tool <workflowId> <runId> <toolId> \
       --supervisor <supervisorId> \
       --cwd "<targetDir>" \
       --params '{"key":"value"}' \
       --reason "<brief reason>"
     ```
     *(If a plugin has `policy: "confirm"` and is not auto-approved, tmind automatically presents an approval prompt in the Web UI.)*
   - **Web UI `user_guidance`**: Prioritize the user's live instruction from the Web UI immediately.

3. **Guardrails & Escalation**:
   - Never run destructive shell commands (`rm -rf /`, `git push --force`, etc.).
   - Respect the run's intervention budget (`interventions/maxInterventions`) and per-node retry limit (`maxNodeRetries`).
   - If the same root failure repeats 3 times without progress, or requires credentials/manual approval/product decisions:
     ```bash
     tmind ctl supervisor report <workflowId> <runId> \
       --supervisor <supervisorId> \
       --status escalated \
       --escalation-reason "<clear explanation and recommended next step>" \
       --summary "<short escalation headline>"
     ```
     Then present the findings clearly to the user and wait for their reply.

4. **Return to watching**: After triggering a node action (`follow-up`, `run`, `continue`), report watching status and loop back to `tmind ctl supervisor wait`:
   ```bash
   tmind ctl supervisor report <workflowId> <runId> \
     --supervisor <supervisorId> \
     --status watching \
     --summary "已派发恢复动作，继续监听流水线进展"
   ```
