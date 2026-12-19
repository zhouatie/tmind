import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './config.mjs';

function readTextFileSafe(filePath, { cwd = '', fs: fsImpl = fs, maxChars = 40000 } = {}) {
  if (!filePath || typeof filePath !== 'string') return '';
  const expanded = expandHome(filePath);
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : cwd
      ? path.resolve(cwd, expanded)
      : path.resolve(expanded);
  if (!fsImpl.existsSync(resolved)) return '';
  try {
    const raw = fsImpl.readFileSync(resolved, 'utf-8').replace(/\r\n/g, '\n').trim();
    if (!raw) return '';
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n\n...(truncated)` : raw;
  } catch {
    return '';
  }
}

export function buildCoreCapabilityGuide({
  platform = 'auto',
  device = '',
  hostId = '',
  deviceLabel = '',
  parallelWorker = false,
  target = '',
} = {}) {
  if (platform === 'web') {
    return `## T3 Code 自动化执行规范（Web 浏览器）
1. **优先使用 T3 Code 内置浏览器工具**（\`preview_status\` → \`preview_open\`），让用户可在共享预览面板实时观察操作过程。
2. 优先使用结构化定位器（snapshot locators）而非盲点坐标；关键状态变化后截图/验证 DOM 与视觉结果。
3. ${target ? `目标页面 URL：\`${target}\`` : '如未显式指定 URL，请结合测试上下文与环境说明确认访问地址。'}
4. 仅在完成本轮验收且不再需要人工复查时关闭自己新开的标签页；如发现缺陷，保留清晰证据（复现步骤、错误信息、截图路径）。`;
  }

  const deviceHint = device
    ? hostId
      ? `**必须严格绑定指定设备**：\`hostId="${hostId}"\`，\`deviceId="${device}"\`${deviceLabel ? `（${deviceLabel}）` : ''}。请直接传这两个参数调用 \`device_open\`，**严禁打开或触碰其他设备**。`
      : `目标设备优先选用 \`${device}\`（如在 \`device_list\` 中存在请直接传入对应 \`hostId\` 与 \`deviceId\`）。`
    : '先调用 `device_list` 查看可用设备，优先选用已启动（Booted）的目标平台模拟器。';

  const parallelNotice = parallelWorker
    ? `\n5. **多设备并行隔离约束**：当前有多个并行 Worker 同时在各自独占的模拟器上执行其他解耦用例，你只能操作分配给你的设备（\`${hostId || 'local'}/${device}\`），绝不抢占其他设备会话。`
    : '';

  const targetHint = target
    ? `目标应用 / 入口：\`${target}\`（调用 \`open\` 启动或深链直达）。`
    : '如环境说明或领域知识包已给出包名/Bundle ID/深链，按该约定打开目标应用。';

  return `## T3 Code 自动化执行规范（Device / agent-device）
1. **必须通过 T3 Code 内置 Device 工具驱动模拟器**，让用户可在 T3 Code 右侧 Device 面板实时观看整个测试过程：
   - 第一步：${hostId && device ? `**直接调用 \`device_open({ hostId: "${hostId}", deviceId: "${device}" })\` 绑定专属设备，无需先调用 \`device_list\`**（外层已完成设备可用性校验）。` : `调用 \`device_list\` 获取设备 \`hostId\` 与 \`deviceId\`（${deviceHint}），再调用 \`device_open\` 绑定设备。`}
   - 第二步：使用 \`device_open\` 返回的专属 \`agent-device\` 命令执行全部 UI 交互，常用命令（无需先跑 \`help\` 探路）：\`open <app>\`、\`snapshot -i\`（获取 \`@eN\` 定位）、\`press <@ref|x y> [--settle]\`（坐标单位为逻辑 pt）、\`type "<text>"\` / \`fill <@ref> "<text>"\`、\`swipe <x1 y1 x2 y2>\`、\`screenshot <path>\`。
   - 第三步：每次关键操作前后调用 \`device_screenshot\` 查看屏幕，基于真实画面与 UI 树共同判定断言，禁止仅凭猜测下结论。
2. **禁止绕过 Device 工具**直接用 \`xcrun simctl\` / \`adb\` / \`idb\` 模拟点击、输入或截屏（但可用于构建、安装、日志查看、端口转发等 \`agent-device\` 不覆盖的辅助操作）。
3. **高效执行与精简轮次**：
   - 本场景节点 ID 已全部列在下方，**禁止单独跑 \`which t3-autotest-cli\`、\`cat\` 读导图文件、\`ls\` 或 \`help\` 探路**；可将 \`mkdir -p\`、关键证据截屏（\`$AD screenshot <path>\`）与 \`t3-autotest-cli tree mark-batch\` 合并在同一条 shell 命令中完成。
   - 若刚打开 App 停留在历史会话遗留的异常弹窗/登录安全验证页/Debug 菜单且当前场景无需登录，直接冷重启一次 App（\`close <app> && open <app>\`）回到首页，避免耗费多轮摸索返回。
4. **禁止多会话抢占**：同一台设备只保持当前 T3 Code \`device_open\` 建立的会话，不要同时拉起其他自动化框架的独占设备会话。
5. ${targetHint}${parallelNotice}
${parallelWorker ? '7' : '6'}. **前置阻塞快速止损红线**：若登录或环境前置遇到**人工安全门禁**（滑块/图形验证码、短信/邮箱二次验证、扫码/原设备确认、MFA/人机校验）或连续 2 次尝试仍无法完成登录/环境准备，**严禁手搓验证码或无休止重试**，必须立即将当前场景标为 \`blocked\`（说明具体阻塞原因与截图路径）并结束本轮回复，以便外层熔断该设备槽位并交由其他健康设备接管。`;
}

export function buildTreeMarkGuide(
  treeFile,
  activeCase = null,
  runnerLabel = '',
  { parallelWorker = false } = {}
) {
  if (!treeFile) return '';
  const caseIdHint = activeCase?.id || '<caseId>';
  const leafHint = activeCase?.leafIds?.[0] || '<nodeId>';
  const runnerFlag = runnerLabel ? ` --runner "${runnerLabel.replace(/"/g, '\\"')}"` : '';
  const parallelScopeHint = parallelWorker
    ? `\n- **并行统计说明**：命令返回的 \`caseStats\` 是**你负责的当前场景**进度（\`remainingIds\` 为本场景剩余未完成节点）；\`stats\` 为全树统计（包含其他并行设备仍在跑的 \`running/pending\`）。只需确认 \`caseStats.remainingIds\` 为空即可，**严禁因为全树仍有 \`running\` 去读或排查本地导图文件**。`
    : '';
  return `## 实时进度导图回写（必须实时执行，禁止拖到最后统一补写）
本轮测试已关联实时导图文件 \`${treeFile}\`（tmind 会实时监听并点亮对应节点）：
- **开始步骤前标记进行中**：
  \`t3-autotest-cli tree mark --file "${treeFile}" --node "${leafHint}" --status running${runnerFlag}\`
- **同一页面验证完多个步骤/断言时优先批量回写**（减少往返轮次）：
  \`t3-autotest-cli tree mark-batch --file "${treeFile}" --nodes "id1,id2" --status passed${runnerFlag} --note "<简短证据>"\`
- **失败或阻塞时立刻标记并附原因/截图**：
  \`t3-autotest-cli tree mark --file "${treeFile}" --node "${leafHint}" --status failed${runnerFlag} --error "<失败原因>" --screenshot "<截图绝对路径>"\`（阻塞用 \`--status blocked\`）${parallelScopeHint}
- **回复末尾必须附一行结构化兜底标签**（供外层精确校验与补齐）：
  \`<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${caseIdHint}","status":"passed|failed|blocked","nodes":{"${leafHint}":"passed"}} -->\``;
}

export function buildDomainKnowledgeSection(
  {
    playbook = null,
    learnedKnowledgeText = '',
    learnedKnowledgeScope = '',
    globalSystemPrompt = '',
    globalPromptFiles = [],
    extraPrompt = '',
    promptFile = '',
    cwd = '',
  } = {},
  deps = {}
) {
  const fsImpl = deps.fs || fs;
  const parts = [];

  if (playbook) {
    const header = `### 领域提示词包：${playbook.name} (${playbook.id})`;
    const bodyParts = [];
    if (playbook.description) {
      bodyParts.push(`> ${playbook.description}`);
    }
    if (playbook.prompt) {
      bodyParts.push(playbook.prompt);
    }
    for (const file of playbook.promptFiles || []) {
      const content = readTextFileSafe(file, { cwd, fs: fsImpl });
      if (content) {
        bodyParts.push(`#### 附加文档 (${file})\n${content}`);
      }
    }
    if (bodyParts.length > 0) {
      parts.push(`${header}\n\n${bodyParts.join('\n\n')}`);
    }
  }

  if (learnedKnowledgeText && learnedKnowledgeText.trim()) {
    const scopeHint = learnedKnowledgeScope ? ` (${learnedKnowledgeScope})` : '';
    parts.push(
      `### 历史实操经验${scopeHint}（自动沉淀，按需参考；若 App 改版导致失效请以实时画面为准并在收尾通过 invalidatedIds 上报）\n${learnedKnowledgeText.trim()}`
    );
  }

  if (globalSystemPrompt && globalSystemPrompt.trim()) {
    parts.push(`### 全局底层提示词\n${globalSystemPrompt.trim()}`);
  }

  for (const file of globalPromptFiles || []) {
    const content = readTextFileSafe(file, { cwd, fs: fsImpl });
    if (content) {
      parts.push(`### 全局附加提示词文件 (${file})\n${content}`);
    }
  }

  if (promptFile && promptFile.trim()) {
    const content = readTextFileSafe(promptFile, { cwd, fs: fsImpl });
    if (content) {
      parts.push(`### 本次运行附加提示词文件 (${promptFile})\n${content}`);
    }
  }

  if (extraPrompt && extraPrompt.trim()) {
    parts.push(`### 本次运行附加指令\n${extraPrompt.trim()}`);
  }

  if (parts.length === 0) return '';
  return `## 领域底层知识与操作约定（请严格遵循）\n\n${parts.join('\n\n')}`;
}

export function buildKnowledgeCaptureGuide({ enabled = true, platform = 'auto', concise = false } = {}) {
  if (!enabled) return '';
  const plat = platform && platform !== 'auto' ? platform : 'ios|android|web|all';
  if (concise) {
    return `如本轮踩到了**可跨需求复用的 App 操作坑点且已亲测解决**（如弹窗关闭、深链入口、控件定位、等待时机、账号/调试开关），或某条历史经验 \`[K-xx]\` 生效/已失效，请在回复末尾附一行（无新经验或未用到历史经验可省略；严禁记录一次性业务 Bug、未验证猜测或密码/Token）：
\`<!-- T3_AUTOTEST_LEARNINGS {"learnings":[{"category":"popup|navigation|locator|timing|env","platform":"${plat}","trigger":"触发画面或现象","workaround":"已验证有效的解法","verified":true}],"usedIds":[],"invalidatedIds":[]} -->\``;
  }
  return `## 操作经验自主沉淀（仅在有新收获或命中/发现失效经验时附带）
- **只沉淀可复用的操作壁垒**：例如冷启动/促销/权限弹窗怎么关闭、深链/隐藏入口路径、控件定位坑点、动效/加载等待时机、调试开关/登录态切换技巧；且必须是**本轮已亲测验证有效**的解法。
- **严禁沉淀**：本次需求的业务代码 Bug、未经验证的猜想、具体密码/Token/手机号或一次性测试数据。若一路顺利无新坑，可省略此标签或令 \`learnings\` 为空数组。
- 若上方「历史实操经验」中某条 \`[K-xx]\` 帮到了你，列入 \`usedIds\`；若某条因 App 改版已失效，列入 \`invalidatedIds\` 以便自动淘汰。
- 在回复末尾附单行标签：
  \`<!-- T3_AUTOTEST_LEARNINGS {"learnings":[{"category":"popup|navigation|locator|timing|env","platform":"${plat}","trigger":"触发画面或现象","workaround":"已验证有效的解法","verified":true}],"usedIds":[],"invalidatedIds":[]} -->\``;
}

export function buildInitialTestPrompt(ctx, deps = {}) {
  const sections = [];

  sections.push(
    '你是负责端到端 UI 自动化测试的工程师，请在当前 T3 Code 会话中使用 T3 Code 内置设备/浏览器能力完成本轮测试验证，并用真实可复核证据给出结论。'
  );

  // 1. Core T3 Code capability instructions
  sections.push(
    buildCoreCapabilityGuide({
      platform: ctx.platform,
      device: ctx.device,
      hostId: ctx.hostId,
      deviceLabel: ctx.deviceLabel,
      parallelWorker: Boolean(ctx.parallelWorker),
      target: ctx.target,
    })
  );

  // 2. Pluggable domain knowledge / playbooks / system prompt
  const domainSection = buildDomainKnowledgeSection(
    {
      playbook: ctx.playbook,
      learnedKnowledgeText: ctx.learnedKnowledgeText,
      learnedKnowledgeScope: ctx.learnedKnowledgeScope,
      globalSystemPrompt: ctx.globalSystemPrompt,
      globalPromptFiles: ctx.globalPromptFiles,
      extraPrompt: ctx.extraPrompt,
      promptFile: ctx.promptFile,
      cwd: ctx.cwd,
    },
    deps
  );
  if (domainSection) {
    sections.push(domainSection);
  }

  // 3. Runtime context
  const metaLines = [
    ctx.cwd ? `- 工作目录: \`${ctx.cwd}\`` : '',
    `- 目标平台: \`${ctx.platform || 'auto'}\``,
    ctx.hostId ? `- 目标宿主机 (hostId): \`${ctx.hostId}\`` : '',
    ctx.device ? `- 目标设备 / 模拟器 (deviceId): \`${ctx.device}\`` : '',
    ctx.deviceLabel ? `- 设备显示名: \`${ctx.deviceLabel}\`` : '',
    ctx.target ? `- 目标应用 / URL: \`${ctx.target}\`` : '',
    ctx.metroPort ? `- 本地 Metro 端口: \`${ctx.metroPort}\`` : '',
    ctx.h5Url ? `- 本地 H5 地址: \`${ctx.h5Url}\`` : '',
    ctx.runDir ? `- 本轮报告与产物目录: \`${ctx.runDir}\`` : '',
  ].filter(Boolean);
  sections.push(`## 测试上下文\n${metaLines.join('\n')}`);

  const formattedAccountNotes = (() => {
    const raw = String(ctx.accountEnvNotes || '').trim();
    if (!raw) return '';
    const policy = String(ctx.accountPolicy || '').trim().toLowerCase();
    if (policy === 'strict') {
      return `【本设备独占隔离账号（强隔离策略）】\n${raw}`;
    }
    return `【备用测试账号（优先复用已有登录态）】\n若设备当前已登录可用非匿名账号且用例未指定特定账号/角色，请**直接复用当前登录态，切勿退出或强行切号**；仅当设备处于未登录/游客态或用例明确要求换号时，再使用以下账号：\n${raw}`;
  })();

  const mergedEnvNotes = [ctx.envNotes, ctx.deviceEnvNotes, formattedAccountNotes]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n\n');
  if (mergedEnvNotes) {
    sections.push(`## 已准备的环境与前置说明（请直接复用，无需盲猜）\n${mergedEnvNotes}`);
  }

  // 4. Test scope
  const scopeParts = [];
  const treeSummary = ctx.treeSummary;
  const hasTree = Boolean(treeSummary?.found && treeSummary.enabledLeafCount > 0);
  const activeCase = ctx.activeCase || null;
  const totalCases = Number(ctx.totalCases || 0);
  const caseIndex = Number(ctx.caseIndex || 0);
  const isOrchestratedTurn = Boolean(activeCase && totalCases > 1);

  if (isOrchestratedTurn) {
    const overview =
      Array.isArray(ctx.allCaseTitles) && ctx.allCaseTitles.length > 0
        ? `\n\n全部已勾选场景总览（共 ${totalCases} 个，外层将在同一 T3 会话内逐场景推进）：\n${ctx.allCaseTitles
            .map((t, idx) => `${idx + 1}. ${t}${idx === caseIndex ? '  ← 【本轮执行】' : ''}`)
            .join('\n')}`
        : '';
    scopeParts.push(
      `### 本轮唯一执行场景（第 ${caseIndex + 1}/${totalCases} 个）：${activeCase.title}（共 ${activeCase.leafIds.length} 项）\n**硬性约束**：\n1. 本轮**仅执行下方这 1 个场景**，完成验证并回写导图后立即结束本轮回复，**不要提前执行后续场景**。\n2. 严禁扩测未勾选场景。\n${activeCase.lines.join('\n')}${overview}`
    );
  } else if (hasTree) {
    scopeParts.push(
      `### 本轮唯一执行范围：导图已勾选的测试用例（共 ${treeSummary.enabledCaseCount || 1} 个场景 / ${treeSummary.enabledLeafCount} 项）\n**硬性约束**：严格按节点顺序仅执行已勾选分支，严禁自行扩测未勾选场景。\n${treeSummary.lines.join('\n')}`
    );
  }

  if (ctx.casesText && ctx.casesText.trim()) {
    scopeParts.push(`### 用例与验收条件\n${ctx.casesText.trim()}`);
  }
  if (ctx.casesFileContent && ctx.casesFileContent.trim()) {
    scopeParts.push(`### 用例文件内容 (${ctx.casesFile})\n${ctx.casesFileContent.trim()}`);
  }
  if (!hasTree && ctx.parentOutputText && ctx.parentOutputText.trim()) {
    scopeParts.push(`### 上游节点输出参考\n${ctx.parentOutputText.trim()}`);
  }

  if (scopeParts.length > 0) {
    sections.push(`## 待验证用例与验收范围\n${scopeParts.join('\n\n')}`);
  } else {
    sections.push(
      '## 待验证用例与验收范围\n当前未提供显式用例清单，请结合当前工作区代码改动（`git status` / `git diff`）与目标应用页面，梳理核心验收点并逐项在设备上实测取证。'
    );
  }

  // 5. Tree mark instructions
  if (hasTree && ctx.treeViewFile) {
    sections.push(
      buildTreeMarkGuide(ctx.treeViewFile, activeCase, ctx.deviceLabel || ctx.device || '', {
        parallelWorker: Boolean(ctx.parallelWorker),
      })
    );
  }

  // 6. Deliverables
  if (isOrchestratedTurn) {
    const closeDeviceOnFinish = Boolean(ctx.closeDeviceOnFinish);
    const closeCall =
      ctx.hostId && ctx.device
        ? `\`device_close({ hostId: "${ctx.hostId}", deviceId: "${ctx.device}", shutdown: false })\``
        : '`device_close({ shutdown: false })`';
    const wrapUpRule = closeDeviceOnFinish
      ? `3. **本场景完成后直接收尾**（预计无后续排队场景）：如本轮有临时注入的 mock / 开关 / 状态改写请恢复原状，并调用 ${closeCall} 释放设备面板占用（注意 \`shutdown: false\`，保持模拟器热备不关机）。`
      : '3. **不要提前关闭跨场景复用的设备会话或清理跨场景登录态**（全部场景完成后统一收尾）。';
    const inlineLearnings = closeDeviceOnFinish
      ? buildKnowledgeCaptureGuide({
          enabled: ctx.knowledgeEnabled !== false,
          platform: ctx.platform,
          concise: true,
        })
      : '';
    sections.push(`## 本场景交付要求
1. 在目标设备上逐条执行本场景的步骤与断言，每次关键判定必须以真实截图 / UI 树为准。
2. 及时执行 \`t3-autotest-cli tree mark\` / \`mark-batch\` 更新实时导图。
${wrapUpRule}
4. 本轮回复结尾给出简短中文结论，并附 \`<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${activeCase.id}","status":"passed|failed|blocked","nodes":{...}} -->\`。${inlineLearnings ? `\n\n${inlineLearnings}` : ''}`);
  } else {
    const knowledgeGuide = buildKnowledgeCaptureGuide({
      enabled: ctx.knowledgeEnabled !== false,
      platform: ctx.platform,
    });
    sections.push(`## 执行与交付要求
1. 逐项执行验证，每条结论必须有当次真实证据（截图 / UI 树状态 / 观测现象）。
2. 如发现缺陷，清晰说明：复现路径、预期结果、实际现象与证据截图路径；若仅做验证未获授权改代码，不要擅自修改业务源码。
3. 如本轮临时改写了 mock / 开关 / 业务数据，测试完成后尽量恢复原状。
4. 最终输出简洁清晰的中文测试总结：通过/失败/阻塞统计、缺陷明细与验证结论。${knowledgeGuide ? `\n\n${knowledgeGuide}` : ''}`);
  }

  return sections.join('\n\n');
}

export function buildCaseContinuePrompt({
  activeCase,
  caseIndex,
  totalCases,
  treeViewFile,
  platform,
  device,
  hostId = '',
  deviceLabel = '',
  parallelWorker = false,
  closeDeviceOnFinish = false,
  knowledgeEnabled = true,
}) {
  const deviceDesc = [hostId, device].filter(Boolean).join('/');
  const closeCall =
    hostId && device
      ? `\`device_close({ hostId: "${hostId}", deviceId: "${device}", shutdown: false })\``
      : '`device_close({ shutdown: false })`';
  const wrapUpLine = closeDeviceOnFinish
    ? `\n4. **本场景完成后直接收尾**（预计无后续排队场景）：恢复任何临时 mock / 开关改写，并调用 ${closeCall} 释放设备面板占用（注意 \`shutdown: false\`，保持模拟器热备不关机）。`
    : '';
  const inlineLearnings = closeDeviceOnFinish
    ? buildKnowledgeCaptureGuide({
        enabled: knowledgeEnabled,
        platform,
        concise: true,
      })
    : '';
  return `继续执行下一个导图场景（第 ${caseIndex + 1}/${totalCases} 个）：**${activeCase.title}**（共 ${activeCase.leafIds.length} 项）

请直接复用本会话已经建立的 \`device_open\` / \`agent-device\` 会话、App 状态与账号登录态（如上一轮已关闭设备会话，直接重新 \`device_open\` 即可），无需重新初始化环境。

## 本轮唯一执行范围
${activeCase.lines.join('\n')}

${buildTreeMarkGuide(treeViewFile, activeCase, deviceLabel || device || '', { parallelWorker })}

## 本场景要求
1. 严格仅执行本场景的 ${activeCase.leafIds.length} 个步骤与断言（勿提前执行后续场景）。
2. 目标平台/设备：\`${platform || 'auto'}\`${deviceDesc ? ` / \`${deviceDesc}\`` : ''}${deviceLabel ? `（${deviceLabel}）` : ''}；每次关键判定以真实截图或 UI 树为准。
3. 及时调用 \`t3-autotest-cli tree mark\` / \`mark-batch\` 更新导图${deviceLabel ? `（可在 \`--note\` 中带设备名 \`[${deviceLabel}]\`）` : ''}。${wrapUpLine}
${closeDeviceOnFinish ? '5' : '4'}. 完成后输出简短中文结论，并在末尾附上：
   \`<!-- T3_AUTOTEST_CASE_RESULT {"caseId":"${activeCase.id}","status":"passed|failed|blocked","nodes":{...}} -->\`${inlineLearnings ? `\n\n${inlineLearnings}` : ''}`;
}

export function buildWorkerFinalizePrompt({
  hostId = '',
  device = '',
  deviceLabel = '',
  platform = 'auto',
  knowledgeEnabled = true,
}) {
  const closeCall =
    hostId && device
      ? `\`device_close({ hostId: "${hostId}", deviceId: "${device}", shutdown: false })\``
      : '`device_close({ shutdown: false })`';
  const knowledgeGuide = buildKnowledgeCaptureGuide({
    enabled: knowledgeEnabled,
    platform,
    concise: true,
  });
  return `分配给本设备${deviceLabel ? `（${deviceLabel}）` : ''}的全部并行测试场景已执行完毕。

请快速收尾：
1. 如本轮有临时注入的 mock / 开关 / 状态改写，请恢复原状。
2. 调用 ${closeCall} 释放本会话的设备面板占用（注意 \`shutdown: false\`，保持模拟器热备不关机）。
3. 输出本设备的简短执行汇总。${knowledgeGuide ? `\n\n${knowledgeGuide}` : ''}`;
}

export function buildFinalizePrompt({
  treeViewFile,
  progressStats,
  platform = 'auto',
  knowledgeEnabled = true,
}) {
  const statsLine = progressStats?.found
    ? `当前导图实时统计：${progressStats.passed}/${progressStats.total} 通过，${progressStats.failed} 失败，${progressStats.blocked} 阻塞，${progressStats.pending} 未执行。`
    : '';
  const knowledgeGuide = buildKnowledgeCaptureGuide({
    enabled: knowledgeEnabled,
    platform,
  });
  return `全部已勾选场景已推进完成，现在进入统一收尾阶段。
${statsLine}

请快速完成以下收尾：
1. 核对导图 \`${treeViewFile}\` 中各节点状态是否完整准确，如有遗漏补调用 \`t3-autotest-cli tree mark\`。
2. 如本轮有临时注入的 mock / 开关 / 状态改写，请恢复原状。
3. 输出简洁的中文最终验收总结：总通过/失败/阻塞数、真实缺陷清单（含证据路径）与整体结论。${knowledgeGuide ? `\n\n${knowledgeGuide}` : ''}`;
}

export function buildFollowUpPrompt({
  message,
  treeViewFile = '',
  platform = 'auto',
  knowledgeEnabled = true,
}) {
  const parts = [String(message || '').trim()];
  if (treeViewFile) {
    parts.push(
      `（如本轮操作影响了用例结论，请同步执行 \`t3-autotest-cli tree mark --file "${treeViewFile}" --node "<nodeId>" --status <passed|failed|blocked>\` 更新导图。）`
    );
  }
  const knowledgeGuide = buildKnowledgeCaptureGuide({
    enabled: knowledgeEnabled,
    platform,
    concise: true,
  });
  if (knowledgeGuide) {
    parts.push(knowledgeGuide);
  }
  return parts.filter(Boolean).join('\n\n');
}
