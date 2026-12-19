import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDecisionPrompt,
  buildSupervisorThreadTitle,
  computeFailureFingerprint,
  extractJsonObject,
  getScopedToolNodes,
  getUpstreamContextToolNodes,
  hasGlobalAutoApproveForTool,
  isDangerousShellCommand,
  isPipelineHealthyAndDone,
  parseAgentEnvelope,
  parseCliArgs,
  parseDecision,
  parseMarkdownDecision,
  resolveDecisionNodeIds,
} from '../src/core.mjs';
import {
  loadSupervisorGlobalConfig,
  readSupervisorConfigForm,
  writeSupervisorConfigForm,
} from '../src/config.mjs';
import {
  applyRunbookConfigTableEdits,
  buildRunbookConfigTable,
  formatRunbookForPrompt,
  loadSupervisorRunbook,
  persistSupervisorLearnings,
  pruneRunbookEntries,
  recordRunbookEntry,
} from '../src/runbook.mjs';

test('isDangerousShellCommand blocks destructive commands and allows lightweight repairs', () => {
  assert.ok(isDangerousShellCommand('rm -rf /'));
  assert.ok(isDangerousShellCommand('rm -rf ~'));
  assert.ok(isDangerousShellCommand('git push origin main --force'));
  assert.ok(isDangerousShellCommand('dd if=/dev/zero of=/dev/disk0'));
  assert.equal(isDangerousShellCommand('rm -f .git/index.lock'), null);
  assert.equal(isDangerousShellCommand('lsof -ti:3000 | xargs kill -9'), null);
  assert.equal(isDangerousShellCommand('pnpm install'), null);
});

test('extractJsonObject parses raw JSON, agent-cli envelope, and markdown fences', () => {
  assert.deepEqual(extractJsonObject('{"diagnosis":"ok","action":"complete"}'), {
    diagnosis: 'ok',
    action: 'complete',
  });

  assert.deepEqual(
    extractJsonObject(
      JSON.stringify({
        ok: true,
        reply: '```json\n{"diagnosis":"test failed","action":"follow_up","nodeId":"n1"}\n```',
      })
    ),
    {
      diagnosis: 'test failed',
      action: 'follow_up',
      nodeId: 'n1',
    }
  );
});

test('isPipelineHealthyAndDone detects treeView failures even when node exited with success', () => {
  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 2, failed: 0, blocked: 0 } },
        },
      ],
    }),
    true
  );

  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 1, failed: 1, blocked: 0 } },
        },
      ],
    }),
    false
  );
});

test('computeFailureFingerprint stabilizes timestamps and differentiates errors', () => {
  const fp1 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:00:00Z Error: login timeout in 1200ms',
      },
    ],
  });
  const fp2 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: login timeout in 1540ms',
      },
    ],
  });
  const fp3 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: checkout 500',
      },
    ],
  });
  assert.ok(fp1);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fp3);
});

test('parseCliArgs parses watch flags cleanly', () => {
  const parsed = parseCliArgs([
    'watch',
    '--server',
    'http://127.0.0.1:3456',
    '--workflow=wf_1',
    '--run',
    'run_1',
  ]);
  assert.equal(parsed.subcommand, 'watch');
  assert.equal(parsed.flags.server, 'http://127.0.0.1:3456');
  assert.equal(parsed.flags.workflow, 'wf_1');
  assert.equal(parsed.flags.run, 'run_1');
});

test('parseDecision parses readable Chinese Markdown decisions without raw JSON', () => {
  const waitReply = `### 诊断
下游构建与测试节点 \`n_06fc55ba\` 当前正在正常执行中，暂缓介入。

### 决策
- **动作**：\`wait\`（等待观察）
- **目标节点**：\`n_06fc55ba\`（构建与测试）
- **等待秒数**：30 秒`;

  assert.deepEqual(parseDecision(waitReply), {
    diagnosis: '下游构建与测试节点 `n_06fc55ba` 当前正在正常执行中，暂缓介入。',
    action: 'wait',
    nodeId: 'n_06fc55ba',
    waitSeconds: 30,
  });

  const followUpReply = `### 诊断
自动化测试节点「登录流程」失败，接口返回 500，需要回流到开发会话修复后重测。

### 决策
- 动作：follow_up
- 目标节点：n_dev
- 等待完成：true
- 完成后继续下游：false
- 后续动作：run_node
- 后续节点：n_test
- 后续级联：true

### 发送指令
请修复登录接口 500 报错：

**原因**：token 校验空指针
- 失败用例：登录流程
- 请修复并确保单测通过`;

  const parsedFollowUp = parseDecision(followUpReply);
  assert.equal(parsedFollowUp.action, 'follow_up');
  assert.equal(parsedFollowUp.nodeId, 'n_dev');
  assert.equal(parsedFollowUp.waitForCompletion, true);
  assert.equal(parsedFollowUp.continueOnSuccess, false);
  assert.deepEqual(parsedFollowUp.nextStep, {
    action: 'run_node',
    nodeId: 'n_test',
    cascade: true,
  });
  assert.match(parsedFollowUp.message, /\*\*原因\*\*：token 校验空指针/);
  assert.match(parsedFollowUp.message, /失败用例：登录流程/);

  const shellReply = `### 诊断
端口 3000 被残留进程占用。

### 决策
- 动作：shell
- 目标节点：n_srv
- 工作目录：/tmp/demo
- 后续步骤：run_node -> n_srv（级联下游：true）

### 执行命令
\`\`\`bash
lsof -ti:3000 | xargs kill -9
\`\`\``;

  assert.deepEqual(parseMarkdownDecision(shellReply), {
    diagnosis: '端口 3000 被残留进程占用。',
    action: 'shell',
    nodeId: 'n_srv',
    cwd: '/tmp/demo',
    command: 'lsof -ti:3000 | xargs kill -9',
    nextStep: {
      action: 'run_node',
      nodeId: 'n_srv',
      cascade: true,
    },
  });

  const treeReply = `### 诊断
仅两个用例失败，定向重跑。

### 决策
- 动作：tree_select_and_run
- 目标节点：n_e2e
- 选中用例：\`c_login\`, \`c_pay\`
- 级联下游：否`;

  assert.deepEqual(parseDecision(treeReply), {
    diagnosis: '仅两个用例失败，定向重跑。',
    action: 'tree_select_and_run',
    nodeId: 'n_e2e',
    selectedTreeNodeIds: ['c_login', 'c_pay'],
    cascade: false,
  });
});

test('parseAgentEnvelope and parseDecision unwrap agent-cli --json envelope with Markdown reply', () => {
  const envelopeRaw = JSON.stringify({
    ok: true,
    exitCode: 0,
    backend: 't3',
    threadId: 'thr_pipeline_42',
    threadLink: 'https://t3.local/threads/thr_pipeline_42',
    reply: `### 诊断
所有节点已成功完成。

### 决策
- 动作：complete

### 结论
目标达成，全部用例通过。`,
  });

  const env = parseAgentEnvelope(envelopeRaw);
  assert.equal(env.isEnvelope, true);
  assert.equal(env.threadId, 'thr_pipeline_42');
  assert.equal(env.threadLink, 'https://t3.local/threads/thr_pipeline_42');

  assert.deepEqual(parseDecision(envelopeRaw), {
    diagnosis: '所有节点已成功完成。',
    action: 'complete',
    reason: '目标达成，全部用例通过。',
  });
});

test('buildSupervisorThreadTitle and buildDecisionPrompt produce readable titles and concise follow-ups', () => {
  const snapshot = {
    workflow: { id: 'wf_1', name: 'tmind 优化' },
    run: { id: 'run_1', name: 'Run #3', status: 'running', supervisor: { interventions: 1 } },
    nodes: [{ id: 'n1', parentId: 'root', kind: 'tool', title: '构建', toolId: 'shell', status: 'failed' }],
  };
  assert.equal(buildSupervisorThreadTitle(snapshot), '监工 · tmind 优化 · Run #3');

  const initial = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:failed', nodeId: 'n1', summary: '构建失败' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
    isFollowUp: false,
    turnNumber: 1,
  });
  assert.match(initial, /不要输出裸 JSON/);
  assert.match(initial, /### 诊断/);

  const followUp = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:failed', nodeId: 'n1', summary: '构建失败' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
    isFollowUp: true,
    turnNumber: 2,
  });
  assert.match(followUp, /第 2 次巡检/);
  assert.doesNotMatch(followUp, /## 决策准则/);
});

test('scoped supervisor helpers ignore out-of-scope nodes and include branch label in thread title', () => {
  const snapshot = {
    workflow: { id: 'wf_1', name: '多分支流水线' },
    run: {
      id: 'run_1',
      name: 'Run #1',
      status: 'running',
      scopeNodeIds: ['n_shared', 'n_a1', 'n_a2'],
      supervisor: {
        id: 'sup_a',
        label: '分支A测试',
        scopeNodeIds: ['n_shared', 'n_a1', 'n_a2'],
        interventions: 0,
      },
    },
    nodes: [
      { id: 'root', kind: 'root', status: 'success' },
      { id: 'n_shared', parentId: 'root', kind: 'tool', title: '共享环境', status: 'success' },
      { id: 'n_a1', parentId: 'n_shared', kind: 'tool', title: '分支A构建', status: 'success' },
      { id: 'n_a2', parentId: 'n_a1', kind: 'tool', title: '分支A测试', status: 'success' },
      { id: 'n_b1', parentId: 'n_shared', kind: 'tool', title: '分支B构建', status: 'failed', exitCode: 1, error: 'boom' },
      { id: 'n_b2', parentId: 'n_b1', kind: 'tool', title: '分支B测试', status: 'idle' },
    ],
  };

  assert.deepEqual(
    getScopedToolNodes(snapshot).map((n) => n.id),
    ['n_shared', 'n_a1', 'n_a2']
  );
  assert.equal(isPipelineHealthyAndDone(snapshot), true);
  assert.equal(computeFailureFingerprint(snapshot), null);
  assert.equal(buildSupervisorThreadTitle(snapshot), '监工 · 多分支流水线 · Run #1 · 分支A测试');

  const prompt = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'run:settled', summary: 'done' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
  });
  assert.match(prompt, /n_a2/);
  assert.doesNotMatch(prompt, /n_b1/);
  assert.doesNotMatch(prompt, /n_b2/);

  const parsed = parseCliArgs([
    'watch',
    '--server',
    'http://127.0.0.1:3456',
    '--workflow',
    'wf_1',
    '--run',
    'run_1',
    '--supervisor',
    'sup_a',
  ]);
  assert.equal(parsed.flags.supervisor, 'sup_a');
});

test('node-anchored supervisor separates monitored scope from upstream context nodes', () => {
  const snapshot = {
    workflow: { id: 'wf_1', name: '分支流水线' },
    run: {
      id: 'run_1',
      name: 'Run #1',
      status: 'running',
      anchorNodeId: 'n_b1',
      scopeNodeIds: ['n_b1', 'n_b2'],
      contextNodeIds: ['n_dev'],
      supervisor: {
        id: 'sup_b',
        anchorNodeId: 'n_b1',
        label: '分支B入口',
        scopeNodeIds: ['n_b1', 'n_b2'],
        contextNodeIds: ['n_dev'],
        interventions: 0,
      },
    },
    nodes: [
      { id: 'root', kind: 'root', status: 'success', supervisorRole: 'root' },
      { id: 'n_dev', parentId: 'root', kind: 'tool', title: '开发会话', toolId: 'dev', status: 'waiting', supportsFollowUp: true, canFollowUpNow: true, supervisorRole: 'context' },
      { id: 'n_b1', parentId: 'n_dev', kind: 'tool', title: '分支B入口', toolId: 'sync', status: 'success', supervisorRole: 'scope' },
      { id: 'n_b2', parentId: 'n_b1', kind: 'tool', title: '分支B测试', toolId: 'test', status: 'success', supervisorRole: 'scope' },
    ],
  };

  assert.deepEqual(
    getScopedToolNodes(snapshot).map((n) => n.id),
    ['n_b1', 'n_b2']
  );
  assert.deepEqual(
    getUpstreamContextToolNodes(snapshot).map((n) => n.id),
    ['n_dev']
  );
  // Upstream context node is waiting, but monitored subtree [n_b1, n_b2] is all success -> healthy!
  assert.equal(isPipelineHealthyAndDone(snapshot), true);

  const prompt = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:failed', nodeId: 'n_b2', summary: 'test failed' }],
    logsByNode: {},
    history: [],
    config: { goal: '修复测试', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
  });
  assert.match(prompt, /本次监工负责的节点/);
  assert.match(prompt, /上游祖先上下文/);
  assert.match(prompt, /n_dev/);
  assert.match(prompt, /n_b2/);
});

test('resolveDecisionNodeIds falls back to unique node title match without misrouting ambiguous titles', () => {
  const snapshot = {
    nodes: [
      { id: 'root', kind: 'root', title: 'Workflow' },
      { id: 'n_dev', kind: 'tool', title: '开发会话' },
      { id: 'n_e2e', kind: 'tool', title: '冒烟测试', resolvedTitle: '冒烟测试 · Android' },
      { id: 'n_dup1', kind: 'tool', title: '构建' },
      { id: 'n_dup2', kind: 'tool', title: '构建' },
    ],
  };

  const resolved = resolveDecisionNodeIds(
    {
      action: 'follow_up',
      nodeId: '「开发会话」',
      nextStep: { action: 'run_node', nodeId: '冒烟测试 · Android', cascade: true },
    },
    snapshot
  );
  assert.equal(resolved.nodeId, 'n_dev');
  assert.equal(resolved.nextStep.nodeId, 'n_e2e');

  const ambiguous = resolveDecisionNodeIds(
    { action: 'run_node', nodeId: '构建' },
    snapshot
  );
  assert.equal(ambiguous.nodeId, '构建');
});

test('buildDecisionPrompt includes waiting(issues) and node:added decision rules', () => {
  const prompt = buildDecisionPrompt({
    snapshot: {
      workflow: { id: 'wf_1', name: '发布流水线' },
      run: { id: 'run_1', name: 'R1', status: 'waiting', supervisor: { interventions: 0 } },
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Root', status: 'success' },
        {
          id: 'n_test',
          parentId: 'root',
          kind: 'tool',
          title: 'Mara 自动化测试',
          toolId: 'mara-e2e',
          status: 'waiting',
          waitingReason: 'issues',
          treeViewSummary: { stats: { passed: 2, failed: 1, blocked: 0, running: 0, pending: 0 }, failedItems: [] },
        },
      ],
    },
    triggers: [{ kind: 'node:issues', nodeId: 'n_test', summary: '存在失败用例' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 5, maxNodeRetries: 3, allowShell: true },
  });
  assert.match(prompt, /status=waiting\(issues\)/);
  assert.match(prompt, /严禁调用 `continue_node` 跳过失败用例/);
  assert.match(prompt, /node:added/);
});

test('parseDecision parses Markdown invoke_tool with JSON or key-value params', () => {
  const replyJson = `### 诊断
测试已通过，发现 backend 子仓库有改动，直接调用 git-commit 提交。

### 决策
- 动作：\`invoke_tool\`
- 插件：\`git-commit\`
- 工作目录：/tmp/raven-workspace/backend
- 原因：提交 backend 子仓库改动

### 插件参数
\`\`\`json
{
  "aiProvider": "agent",
  "stage": "all"
}
\`\`\``;

  assert.deepEqual(parseDecision(replyJson), {
    diagnosis: '测试已通过，发现 backend 子仓库有改动，直接调用 git-commit 提交。',
    action: 'invoke_tool',
    toolId: 'git-commit',
    cwd: '/tmp/raven-workspace/backend',
    reason: '提交 backend 子仓库改动',
    params: { aiProvider: 'agent', stage: 'all' },
  });

  const replyKv = `### 诊断
推送已提交分支。

### 决策
- 动作：invoke_tool
- 工具：git-push
- 工作目录：/tmp/raven-workspace/backend

### 参数
- remote: origin
- setUpstream: true`;

  const parsedKv = parseMarkdownDecision(replyKv);
  assert.equal(parsedKv.action, 'invoke_tool');
  assert.equal(parsedKv.toolId, 'git-push');
  assert.equal(parsedKv.cwd, '/tmp/raven-workspace/backend');
  assert.deepEqual(parsedKv.params, { remote: 'origin', setUpstream: true });
});

test('buildDecisionPrompt injects explicit prompts, workflow note, tool catalog, and trigger output without reading AGENTS.md', () => {
  const prompt = buildDecisionPrompt({
    snapshot: {
      workflow: {
        id: 'wf_raven',
        name: 'Raven 多仓流水线',
        note: '根目录非 git 仓库，子仓库位于 backend/ 和 frontend/',
      },
      run: { id: 'run_1', name: '#1', status: 'success', supervisor: { interventions: 1 } },
      nodes: [
        { id: 'root', parentId: null, kind: 'root', title: 'Root', status: 'success' },
        { id: 'n_dev', parentId: 'root', kind: 'tool', title: '开发', toolId: 't3-session', status: 'success' },
      ],
    },
    triggers: [
      {
        kind: 'tool_run:completed',
        summary: '插件「Git 自动提交」已完成',
        detail: {
          toolId: 'git-commit',
          cwd: '/tmp/raven/backend',
          status: 'success',
          resolvedContext: { commit: 'abc1234' },
          outputTail: 'committed abc1234',
        },
      },
    ],
    logsByNode: {},
    history: [],
    config: {
      goal: '提交并推送改动',
      systemPrompt: '仅对有 diff 的子仓库提交',
      maxInterventions: 10,
      maxNodeRetries: 3,
      allowShell: true,
      allowToolInvocation: true,
    },
    globalConfig: {
      systemPrompt: '禁止推送 worktree 分支',
      autoApproveTools: false,
      autoApproveToolIds: [],
    },
    availableTools: [
      {
        id: 'git-commit',
        name: 'Git 自动提交',
        description: '自动生成提交信息并提交',
        policy: 'auto',
        autoApproved: true,
        capabilities: [],
        params: [{ key: 'stage', label: '暂存范围', type: 'select', options: ['all', 'tracked'] }],
      },
      {
        id: 'git-push',
        name: 'Git 推送远程',
        description: '推送到远程',
        policy: 'confirm',
        autoApproved: false,
        capabilities: ['git-push'],
        params: [{ key: 'remote', label: '远程仓库', type: 'text' }],
      },
    ],
  });

  assert.match(prompt, /全局系统提示词/);
  assert.match(prompt, /禁止推送 worktree 分支/);
  assert.match(prompt, /工作流\/监工系统提示词/);
  assert.match(prompt, /仅对有 diff 的子仓库提交/);
  assert.match(prompt, /工作流备注与上下文/);
  assert.match(prompt, /backend\/ 和 frontend\//);
  assert.match(prompt, /可按需调用的已安装插件/);
  assert.match(prompt, /id=git-commit \| name="Git 自动提交" \| policy=auto/);
  assert.match(prompt, /id=git-push \| name="Git 推送远程" \| policy=confirm\(执行前需人工确认\)/);
  assert.match(prompt, /committed abc1234/);
});

test('supervisor-cli global config form round-trips and evaluates global auto-approve rules', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-sup-cfg-'));
  const cfgPath = path.join(tmpDir, 'supervisor-config.json');
  try {
    const initial = readSupervisorConfigForm(cfgPath, true);
    assert.equal(initial.values.systemPrompt, '');
    assert.equal(initial.values.autoApproveTools, false);
    assert.equal(initial.values.enableRunbook, true);
    assert.ok(Array.isArray(initial.params) && initial.params.length === 4);
    assert.deepEqual(initial.tabs, [
      { id: 'config', label: '配置' },
      { id: 'knowledge', label: '知识库' },
    ]);
    assert.equal(initial.params.find((p) => p.key === 'systemPrompt')?.tab, 'config');
    assert.equal(initial.params.find((p) => p.key === 'enableRunbook')?.tab, 'knowledge');

    writeSupervisorConfigForm(
      {
        systemPrompt: '统一规则：允许免确认自动执行 git-push',
        autoApproveTools: false,
        autoApproveToolIds: 'git-merge',
      },
      cfgPath
    );

    const loaded = loadSupervisorGlobalConfig(cfgPath);
    assert.equal(loaded.systemPrompt, '统一规则：允许免确认自动执行 git-push');
    assert.deepEqual(loaded.autoApproveToolIds, ['git-merge']);
    assert.equal(hasGlobalAutoApproveForTool('git-push', loaded), true);
    assert.equal(hasGlobalAutoApproveForTool('git-merge', loaded), true);
    assert.equal(hasGlobalAutoApproveForTool('deploy-prod', loaded), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseMarkdownDecision parses continue_node output context and externalUrl', () => {
  const decision = parseMarkdownDecision(`### 诊断
已完成代码提交并部署到预发环境。

### 决策
- 动作：continue_node
- 目标节点：n_prompt
- 外部链接：https://pretest-131.example.com

### 产出上下文
\`\`\`json
{"febaseUrl": "https://pretest-131.example.com", "commit": "a1b2c3"}
\`\`\`

### 结论
部署与提交全部完成`);

  assert.equal(decision?.action, 'continue_node');
  assert.equal(decision?.nodeId, 'n_prompt');
  assert.equal(decision?.externalUrl, 'https://pretest-131.example.com');
  assert.deepEqual(decision?.context, {
    febaseUrl: 'https://pretest-131.example.com',
    commit: 'a1b2c3',
  });
  assert.equal(decision?.reason, '部署与提交全部完成');
});

test('buildDecisionPrompt renders pending supervisor handoff instructions and tool catalog in both initial and follow-up turns', () => {
  const snapshot = {
    workflow: { id: 'wf_1', name: '发布流水线' },
    run: { id: 'run_1', name: 'R1', status: 'waiting', supervisor: { interventions: 0 } },
    nodes: [
      { id: 'root', parentId: null, kind: 'root', title: 'Root', status: 'success' },
      {
        id: 'n_prompt',
        parentId: 'root',
        kind: 'tool',
        toolId: 'prompt',
        toolName: 'Prompt 指令',
        title: '部署预发',
        status: 'waiting',
        waitingReason: 'supervisor',
        cwd: '/tmp/repo',
        handoffInstruction: '先提交代码，再调用 febase-pretest-deploy 部署到 131 环境',
        resolvedContext: { issueKey: 'OM-123' },
      },
    ],
  };
  const availableTools = [
    {
      id: 'febase-pretest-deploy',
      name: 'Febase 预发测试部署',
      policy: 'auto',
      params: [{ key: 'envName', type: 'text' }],
    },
  ];

  const initialPrompt = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:handoff', nodeId: 'n_prompt', summary: '节点「部署预发」已移交监工执行' }],
    config: { maxInterventions: 10, maxNodeRetries: 3, allowShell: true, allowToolInvocation: true },
    availableTools,
    isFollowUp: false,
    turnNumber: 1,
  });
  assert.match(initialPrompt, /SUPERVISOR_HANDOFF=true/);
  assert.match(initialPrompt, /待监工执行的节点指令/);
  assert.match(initialPrompt, /先提交代码，再调用 febase-pretest-deploy 部署到 131 环境/);
  assert.match(initialPrompt, /id=febase-pretest-deploy/);

  const followUpPrompt = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'tool_run:completed', summary: '插件执行完成' }],
    config: { maxInterventions: 10, maxNodeRetries: 3, allowShell: true, allowToolInvocation: true },
    availableTools,
    isFollowUp: true,
    turnNumber: 2,
  });
  assert.match(followUpPrompt, /待监工执行的节点指令/);
  assert.match(followUpPrompt, /先提交代码，再调用 febase-pretest-deploy 部署到 131 环境/);
  assert.match(followUpPrompt, /可调用的已安装插件/);
  assert.match(followUpPrompt, /id=febase-pretest-deploy/);
});

test('supervisor parses learnings section, persists runbook and routes autotest learnings via CLI', async () => {
  const decision = parseMarkdownDecision(`### 诊断
通过清理端口并指导测试节点关闭引导浮层，全流程已通过验收。

### 决策
- 动作：complete
- 原因：全部场景已通过

### 沉淀经验
- [流水线环境] Metro 8081 端口被残留 node 进程占用导致启动失败 → 先 lsof -ti:8081 | xargs kill -9 再重启服务节点
- [节点经验] 节点:n_test 首次进入云音乐播放页出现歌词引导蒙层 → 点击屏幕空白区域关闭蒙层后再校验控件`);

  assert.equal(decision?.action, 'complete');
  assert.equal(decision?.learnings?.length, 2);
  assert.equal(decision.learnings[0].target, 'runbook');
  assert.equal(decision.learnings[1].target, 'plugin');
  assert.equal(decision.learnings[1].nodeId, 'n_test');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-sup-runbook-'));
  const runbookPath = path.join(tmpDir, 'supervisor-runbook.json');
  const cliCalls = [];
  try {
    const res = await persistSupervisorLearnings(decision.learnings, {
      runbookPath,
      snapshot: {
        workflow: { id: 'wf_cm', name: '云音乐回归' },
        nodes: [
          {
            id: 'n_test',
            toolId: 't3-autotest',
            context: { t3AutotestPlaybook: 'cloudmusic', platform: 'ios' },
          },
        ],
      },
      runCli: async (cmd, args) => {
        cliCalls.push({ cmd, args });
        return { code: 0, stdout: '{"ok":true}', stderr: '' };
      },
    });

    assert.equal(res.length, 2);
    assert.equal(res[0].destination, 'supervisor-runbook');
    assert.equal(res[1].destination, 't3-autotest');
    assert.equal(res[1].playbook, 'cloudmusic');
    assert.equal(cliCalls.length, 1);
    assert.equal(cliCalls[0].cmd, 't3-autotest-cli');
    assert.ok(cliCalls[0].args.includes('--playbook'));
    assert.ok(cliCalls[0].args.includes('cloudmusic'));
    assert.ok(cliCalls[0].args.includes('--source'));
    assert.ok(cliCalls[0].args.includes('supervisor'));

    const stored = loadSupervisorRunbook(runbookPath);
    assert.equal(stored.items.length, 1);
    const runbookText = formatRunbookForPrompt({ workflowId: 'wf_cm', runbookPath });
    assert.match(runbookText, /R-01/);
    assert.match(runbookText, /Metro 8081/);

    const prompt = buildDecisionPrompt({
      snapshot: {
        workflow: { id: 'wf_cm', name: '云音乐回归' },
        run: { id: 'r1', name: '#1', status: 'running', supervisor: { interventions: 0 } },
        nodes: [],
      },
      triggers: [],
      config: { maxInterventions: 5, maxNodeRetries: 2, allowShell: true },
      globalConfig: { enableRunbook: true },
      runbookText,
    });
    assert.match(prompt, /历史监工自愈经验/);
    assert.match(prompt, /Metro 8081/);

    // Verify dedup and prune
    const dup = recordRunbookEntry(
      {
        symptom: 'Metro 8081 端口被残留 node 进程占用导致启动失败',
        solution: '先 kill 8081 残留进程再重启',
      },
      { runbookPath }
    );
    assert.equal(dup.action, 'merged');

    // Verify visual config table build + edit + add + delete
    const table1 = buildRunbookConfigTable({ runbookPath });
    assert.equal(table1.totalCount, 1);
    assert.equal(table1.field.type, 'table');
    assert.equal(table1.field.tab, 'knowledge');
    assert.deepEqual(table1.field.rowDelete, {
      column: 'action',
      value: 'delete',
      label: '删除经验',
    });
    assert.ok(table1.field.rows.some((r) => r.id === 'R-01'));
    assert.ok(table1.field.rows.some((r) => r.id === '__new__'));

    const editRes = applyRunbookConfigTableEdits(
      {
        'R-01': {
          symptom: 'Metro 8081 端口冲突',
          solution: '释放 8081 端口后重试',
          action: 'keep',
        },
        __new__: {
          symptom: 'iOS 模拟器卡在黑屏无响应',
          solution: '重启对应模拟器再重新执行测试节点',
          action: 'keep',
        },
      },
      { runbookPath }
    );
    assert.equal(editRes.updated, 1);
    assert.equal(editRes.added, 1);
    assert.equal(loadSupervisorRunbook(runbookPath).items.length, 2);

    const delRes = applyRunbookConfigTableEdits(
      { 'R-01': { action: 'delete' }, 'R-02': { action: 'delete' } },
      { runbookPath }
    );
    assert.equal(delRes.deleted, 2);
    assert.equal(loadSupervisorRunbook(runbookPath).items.length, 0);

    const pruned = pruneRunbookEntries({ id: 'R-01', runbookPath });
    assert.equal(pruned.remaining, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
