import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ExecutionEngine,
  ToolRegistry,
  resolveToolSupervisorInvocation,
  validateToolManifest,
} from '../dist/index.js';

test('validateToolManifest validates supervisorHandoff and resolveToolSupervisorInvocation defaults it to disabled', () => {
  const valid = validateToolManifest({
    id: 'prompt-test',
    name: 'Prompt Test',
    category: 'AI',
    mode: 'oneshot',
    command: 'printf "%s\\n" {{shell:params.prompt}}; exit 3',
    supervisorHandoff: {
      exitCodes: [3],
      instruction: '{{params.prompt}}',
      autoStart: true,
    },
  });
  assert.deepEqual(valid.supervisorHandoff, {
    exitCodes: [3],
    instruction: '{{params.prompt}}',
    autoStart: true,
  });
  assert.equal(resolveToolSupervisorInvocation(valid), 'disabled');

  assert.throws(() =>
    validateToolManifest({
      id: 'bad-handoff',
      name: 'Bad Handoff',
      category: 'AI',
      mode: 'oneshot',
      command: 'exit 3',
      supervisorHandoff: { exitCodes: [] },
    })
  );
});

test('ExecutionEngine transitions supervisorHandoff node to waiting(supervisor) and passes completion context/output downstream', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-handoff-core-'));
  process.env.TMIND_HOME = tmpDir;

  try {
    const registry = new ToolRegistry(tmpDir);
    registry.installManifest({
      id: 'upstream-ctx',
      name: 'Upstream',
      category: 'Test',
      mode: 'oneshot',
      provides: {
        issueKey: '{{output.json.issueKey}}',
      },
      command: 'printf \'{"issueKey":"OM-9527"}\'',
    });

    registry.installManifest({
      id: 'prompt-node',
      name: 'Prompt Node',
      category: 'AI',
      mode: 'oneshot',
      params: [{ key: 'prompt', label: '指令', type: 'textarea', required: true }],
      command: 'printf "%s\\n" {{shell:params.prompt}}; exit 3',
      supervisorHandoff: {
        exitCodes: [3],
        instruction: '{{params.prompt}}',
        autoStart: true,
      },
    });

    const downstreamFile = path.join(tmpDir, 'downstream.txt');
    registry.installManifest({
      id: 'downstream-check',
      name: 'Downstream Check',
      category: 'Test',
      mode: 'oneshot',
      command: `printf 'url=%s|parent=%s' {{shell:context.deployUrl}} {{shell:parent.output}} > ${JSON.stringify(downstreamFile)}`,
    });

    const engine = new ExecutionEngine(registry);
    const now = new Date().toISOString();
    const doc = {
      version: 1,
      id: 'wf_handoff',
      name: 'Handoff Workflow',
      updatedAt: now,
      inputs: [{ key: 'env', label: '环境', type: 'text', default: 'pretest-131' }],
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Root', params: {}, createdAt: now },
        {
          id: 'n_up',
          parentId: 'root',
          kind: 'tool',
          toolId: 'upstream-ctx',
          title: 'Upstream',
          params: {},
          createdAt: now,
        },
        {
          id: 'n_prompt',
          parentId: 'n_up',
          kind: 'tool',
          toolId: 'prompt-node',
          title: 'Deploy Prompt',
          params: {
            prompt: '为单号 {{context.issueKey}} 部署到 {{inputs.env}}',
          },
          createdAt: now,
        },
        {
          id: 'n_down',
          parentId: 'n_prompt',
          kind: 'tool',
          toolId: 'downstream-check',
          title: 'Downstream',
          params: {},
          createdAt: now,
        },
      ],
    };

    const runRes = await engine.runWorkflow(doc, { runId: 'run_1', keepDaemons: true });
    assert.equal(runRes.paused, true);
    assert.equal(runRes.status, 'waiting');
    assert.equal(runRes.states.n_up.status, 'success');
    assert.equal(runRes.states.n_prompt.status, 'waiting');
    assert.equal(runRes.states.n_prompt.waitingReason, 'supervisor');
    assert.equal(
      runRes.states.n_prompt.handoffInstruction,
      '为单号 OM-9527 部署到 pretest-131'
    );
    assert.equal(runRes.states.n_down, undefined);
    assert.equal(fs.existsSync(downstreamFile), false);

    const contRes = await engine.continueFromNode(doc, 'n_prompt', {
      runId: 'run_1',
      keepDaemons: true,
      completion: {
        summary: '已完成部署',
        output: 'DEPLOY_DONE_131',
        context: { deployUrl: 'https://pretest-131.example.com' },
        externalUrl: 'https://pretest-131.example.com',
      },
    });
    assert.equal(contRes.ok, true);
    assert.equal(contRes.status, 'success');
    assert.equal(contRes.states.n_prompt.status, 'success');
    assert.equal(contRes.states.n_prompt.waitingReason, undefined);
    assert.equal(contRes.states.n_prompt.externalUrl, 'https://pretest-131.example.com');
    assert.equal(
      contRes.states.n_prompt.resolvedContext?.deployUrl,
      'https://pretest-131.example.com'
    );
    assert.equal(contRes.states.n_down.status, 'success');
    const downstreamText = fs.readFileSync(downstreamFile, 'utf-8').trim();
    assert.ok(downstreamText.startsWith('url=https://pretest-131.example.com|parent='));
    assert.ok(downstreamText.includes('DEPLOY_DONE_131'));
    assert.equal(
      fs.readFileSync(contRes.states.n_prompt.outputFile, 'utf-8').trim(),
      'DEPLOY_DONE_131'
    );
  } finally {
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
