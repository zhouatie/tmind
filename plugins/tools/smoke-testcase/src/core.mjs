import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXIT_CODES = {
  OK: 0,
  FAILED: 1,
  INVALID_INPUT: 2,
};

export const VALID_MODES = new Set(['ai', 'reuse', 'refine']);
export const VALID_TARGET_TYPES = new Set(['auto', 'web', 'desktop', 'mobile', 'cli', 'api']);

const ASSERT_PREFIX_RE = /^(?:断言|预期|期望|assert|aiAssert|expect)\s*\d*\s*[:：]\s*/i;
const STEP_PREFIX_RE = /^(?:步骤|操作|step|action)\s*\d*\s*[:：]\s*/i;

export function formatHelp() {
  return `smoke-testcase-cli — 生成、复用与对话更新本地冒烟测试用例树（TreeView JSON，不同步远程）

用法:
  smoke-testcase-cli [generate|reuse|refine] [options]

常用选项:
  --mode <ai|reuse|refine>          执行模式（默认 ai；子命令 reuse / refine 会自动设置）
  --cwd, -C <dir>                   工作区目录（默认当前目录）
  --name <title>                    功能 / 需求 / 工具名称（留空默认取目录名）
  --target-type <type>              目标形态：auto（默认）| web | desktop | mobile | cli | api
  --spec-file <path>                可选：需求文档 / PRD / 设计文档路径
  --tree-file <path>                可选：用例树落盘文件路径（默认 <cwd>/.tmind-testcases/<slug>.tree.json）
  --prompt <text>                   补充测试重点 / 验收场景说明
  --parent-output-file <path>       可选：上游节点 stdout 输出文件
  --ai-provider <provider>          AI 后端：agent（默认）| t3 | claude | codex | custom | none
  --ai-profile <profile>            agent-cli 模型档位（如 balanced / coding / fast）
  --ai-model <model>                agent-cli 指定模型
  --ai-cmd <cmd>                    --ai-provider custom 时执行的命令（stdin 传入提示词，stdout 输出 JSON）
  --ai-thread-id <id>               可选：复用已有 T3 会话 ID 继续追问（失败自动无状态降级）
  --reset-status                    reuse 模式下重置所有节点执行状态为待执行
  --dry-run                         仅预演（不调用 AI，不写入本地用例树文件）

refine（对话增量更新）额外选项:
  --message, -m <text>              修改指令（留空时回退读取 TMIND_INPUT）
  --target-node-id <id>             可选：仅针对该节点及其子分支局部修改
  --target-node-title <title>       可选：目标节点标题
  --target-node-path <path>         可选：目标节点完整路径
`;
}

function expandHome(raw, homeDir = os.homedir()) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

export function slugify(raw, fallback = 'smoke-testcase') {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || fallback;
}

export function computeTreeCounts(tree) {
  const stats = {
    entries: 0,
    cases: 0,
    leaves: 0,
    enabledLeaves: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    running: 0,
    pending: 0,
    skipped: 0,
  };
  if (!tree?.root) return stats;

  const walk = (node, ancestorEnabled = true) => {
    const effective = ancestorEnabled && node.enabled !== false;
    const children = Array.isArray(node.children) ? node.children : [];
    const kind = String(node.kind || '').toLowerCase();
    if (kind === 'entry') stats.entries += 1;
    if (kind === 'case') stats.cases += 1;
    if (children.length === 0 && node !== tree.root) {
      stats.leaves += 1;
      if (effective) stats.enabledLeaves += 1;
      if (!effective || node.status === 'skipped') stats.skipped += 1;
      else if (node.status === 'passed') stats.passed += 1;
      else if (node.status === 'failed') stats.failed += 1;
      else if (node.status === 'blocked') stats.blocked += 1;
      else if (node.status === 'running') stats.running += 1;
      else stats.pending += 1;
      return;
    }
    for (const c of children) walk(c, effective);
  };
  walk(tree.root, true);
  return stats;
}

function readParentContextText(parentOutputFile, fsImpl = fs) {
  if (!parentOutputFile || !fsImpl.existsSync(parentOutputFile)) {
    return { raw: '', parsed: null };
  }
  try {
    const raw = fsImpl.readFileSync(parentOutputFile, 'utf-8').trim();
    if (!raw) return { raw: '', parsed: null };
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try {
        return { raw: raw.slice(0, 12000), parsed: JSON.parse(raw) };
      } catch {
        return { raw: raw.slice(0, 12000), parsed: null };
      }
    }
    return { raw: raw.slice(0, 12000), parsed: null };
  } catch {
    return { raw: '', parsed: null };
  }
}

export function collectProjectDocsSummary(cwd, specFile, fsImpl = fs, homeDir = os.homedir()) {
  const sections = [];
  let resolvedSpec = '';

  if (specFile && String(specFile).trim()) {
    resolvedSpec = path.resolve(cwd, expandHome(specFile, homeDir));
    if (!fsImpl.existsSync(resolvedSpec)) {
      throw new Error(`找不到指定的需求/规格文档: ${resolvedSpec}`);
    }
    const content = fsImpl.readFileSync(resolvedSpec, 'utf-8').trim();
    if (content) {
      sections.push(`### ${path.basename(resolvedSpec)}\n${content.slice(0, 10000)}`);
    }
  }

  // Lightweight package.json summary
  const pkgPath = path.join(cwd, 'package.json');
  if (fsImpl.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf-8'));
      const summary = {
        ...(pkg.name ? { name: pkg.name } : {}),
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(pkg.bin ? { bin: pkg.bin } : {}),
        ...(pkg.scripts && typeof pkg.scripts === 'object'
          ? { scripts: Object.keys(pkg.scripts).slice(0, 15) }
          : {}),
      };
      if (Object.keys(summary).length > 0) {
        sections.push(`### package.json\n${JSON.stringify(summary, null, 2)}`);
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // Lightweight README / PRD fallback if no explicit spec file was provided
  if (!resolvedSpec) {
    for (const candidate of ['PRD.md', 'README.md']) {
      const full = path.join(cwd, candidate);
      if (fsImpl.existsSync(full)) {
        try {
          const content = fsImpl.readFileSync(full, 'utf-8').trim();
          if (content) {
            sections.push(`### ${candidate}\n${content.slice(0, 2500)}`);
            break;
          }
        } catch {
          // Ignore read error
        }
      }
    }
  }

  return sections.join('\n\n').slice(0, 12000);
}

export async function collectGitContext(cwd, execGit) {
  if (typeof execGit !== 'function') {
    return { branch: '', summary: '' };
  }
  const safeGit = async (args) => {
    try {
      return String(await execGit(args, cwd)).trim();
    } catch {
      return '';
    }
  };

  const branch = await safeGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusShort = (await safeGit(['status', '--short'])).slice(0, 1500);
  const diffStat = (await safeGit(['diff', '--stat', 'HEAD'])).slice(0, 2500);

  const parts = [];
  if (branch) parts.push(`- 当前分支: ${branch}`);
  if (statusShort) parts.push(`### 工作区变更状态\n${statusShort}`);
  if (diffStat) parts.push(`### 未提交改动统计\n${diffStat}`);

  // When working tree is clean on a feature branch, check recent commits & diff vs base branch
  if (!diffStat) {
    const recentCommits = (await safeGit(['log', '-n', '5', '--oneline'])).slice(0, 1200);
    if (recentCommits) {
      parts.push(`### 最近提交\n${recentCommits}`);
    }
    if (branch && branch !== 'main' && branch !== 'master' && branch !== 'HEAD') {
      const baseDiff =
        (await safeGit(['diff', '--stat', 'main...HEAD'])) ||
        (await safeGit(['diff', '--stat', 'master...HEAD']));
      if (baseDiff) {
        parts.push(`### 相对主干改动统计\n${baseDiff.slice(0, 2000)}`);
      }
    }
  }

  return {
    branch,
    summary: parts.join('\n\n').slice(0, 4500),
  };
}

export function parseFlowItem(item) {
  if (typeof item === 'string') {
    const raw = item.replace(/^\d+[.)、]\s*/, '').trim();
    if (!raw) return null;
    if (ASSERT_PREFIX_RE.test(raw)) {
      const title = raw.replace(ASSERT_PREFIX_RE, '').trim();
      return title ? { kind: 'assert', title } : null;
    }
    const title = raw.replace(STEP_PREFIX_RE, '').trim();
    return title ? { kind: 'step', title } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const rawKind = String(item.kind || item.type || '').toLowerCase();
  let kind =
    rawKind === 'assert' || rawKind === 'aiassert' || rawKind === 'expect' ? 'assert' : 'step';
  let title = String(item.title || item.text || item.value || item.assert || item.step || '').trim();
  if (!rawKind && item.assert && !item.step) kind = 'assert';
  title = title
    .replace(/^\d+[.)、]\s*/, '')
    .replace(ASSERT_PREFIX_RE, '')
    .replace(STEP_PREFIX_RE, '')
    .trim();
  if (!title) return null;
  const description = item.description ? String(item.description).trim() : '';
  return { kind, title, ...(description ? { description } : {}) };
}

function cloneNodeDeep(node) {
  return JSON.parse(JSON.stringify(node));
}

function ensureUniqueTreeIds(root) {
  const seen = new Set();
  const walk = (node, fallbackPrefix) => {
    let id = String(node.id || fallbackPrefix).trim() || fallbackPrefix;
    if (seen.has(id)) {
      let n = 2;
      while (seen.has(`${id}-${n}`)) n += 1;
      id = `${id}-${n}`;
    }
    seen.add(id);
    node.id = id;
    if (Array.isArray(node.children)) {
      node.children.forEach((child, idx) => {
        walk(child, `${id}-${child.kind || 'node'}-${idx + 1}`);
      });
    }
  };
  walk(root, 'root');
}

export function normalizeGeneratedTree(raw, fallbackTitle = '冒烟测试用例') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const entriesRaw = Array.isArray(src.entries)
    ? src.entries
    : Array.isArray(src.root?.children)
      ? src.root.children
      : [];

  const entries = [];
  entriesRaw.forEach((entry, eIdx) => {
    if (!entry || typeof entry !== 'object') return;
    const entryId = String(entry.id || `entry-${eIdx + 1}`).trim();
    const entryTitle = String(entry.title || entry.name || `入口 ${eIdx + 1}`).trim();
    const casesRaw = Array.isArray(entry.cases)
      ? entry.cases
      : Array.isArray(entry.children)
        ? entry.children
        : [];
    const cases = [];

    casesRaw.forEach((cNode, cIdx) => {
      if (!cNode || typeof cNode !== 'object') return;
      const caseId = String(cNode.id || `${entryId}-case-${cIdx + 1}`).trim();
      const caseTitle = String(cNode.title || cNode.name || `场景 ${cIdx + 1}`).trim();
      const children = [];

      if (Array.isArray(cNode.flow) && cNode.flow.length > 0) {
        cNode.flow.forEach((item, fIdx) => {
          const parsed = parseFlowItem(item);
          if (!parsed) return;
          children.push({
            id: String(
              (item && typeof item === 'object' && item.id) || `${caseId}-${parsed.kind}-${fIdx + 1}`
            ).trim(),
            kind: parsed.kind,
            title: parsed.title,
            ...(parsed.description ? { description: parsed.description } : {}),
            status: 'pending',
            enabled: item && typeof item === 'object' && item.enabled === false ? false : true,
          });
        });
      } else if (Array.isArray(cNode.children) && cNode.children.length > 0) {
        cNode.children.forEach((leaf, lIdx) => {
          if (!leaf || typeof leaf !== 'object') return;
          const kind = String(leaf.kind || 'step').toLowerCase() === 'assert' ? 'assert' : 'step';
          const title = String(leaf.title || leaf.name || '').trim();
          if (!title) return;
          children.push({
            id: String(leaf.id || `${caseId}-${kind}-${lIdx + 1}`).trim(),
            kind,
            title,
            ...(leaf.description ? { description: String(leaf.description).trim() } : {}),
            status: 'pending',
            enabled: leaf.enabled === false ? false : true,
          });
        });
      } else {
        const stepsList = Array.isArray(cNode.steps)
          ? cNode.steps
          : typeof cNode.steps === 'string'
            ? cNode.steps.split(/\r?\n/)
            : [];
        const assertsList = Array.isArray(cNode.asserts || cNode.expected)
          ? cNode.asserts || cNode.expected
          : typeof (cNode.asserts || cNode.expected) === 'string'
            ? String(cNode.asserts || cNode.expected).split(/\r?\n/)
            : [];

        stepsList.forEach((s, idx) => {
          const text =
            typeof s === 'string'
              ? s.replace(/^\d+[.)、]\s*/, '').trim()
              : String(s?.title || '').trim();
          if (!text) return;
          children.push({
            id: `${caseId}-step-${idx + 1}`,
            kind: 'step',
            title: text,
            status: 'pending',
            enabled: true,
          });
        });

        assertsList.forEach((a, idx) => {
          const text =
            typeof a === 'string'
              ? a.replace(/^\d+[.)、]\s*/, '').trim()
              : String(a?.title || '').trim();
          if (!text) return;
          children.push({
            id: `${caseId}-assert-${idx + 1}`,
            kind: 'assert',
            title: text,
            status: 'pending',
            enabled: true,
          });
        });
      }

      if (children.length > 0) {
        cases.push({
          id: caseId,
          kind: 'case',
          title: caseTitle,
          ...(cNode.precondition || cNode.description
            ? { description: String(cNode.precondition || cNode.description).trim() }
            : {}),
          status: 'pending',
          enabled: cNode.enabled === false ? false : true,
          children,
        });
      }
    });

    if (cases.length > 0) {
      entries.push({
        id: entryId,
        kind: 'entry',
        title: entryTitle,
        ...(entry.description ? { description: String(entry.description).trim() } : {}),
        status: 'pending',
        enabled: entry.enabled === false ? false : true,
        children: cases,
      });
    }
  });

  const title = String(src.title || src.root?.title || fallbackTitle).trim() || fallbackTitle;
  const doc = {
    version: 1,
    title,
    updatedAt: new Date().toISOString(),
    root: {
      id: 'root',
      kind: 'root',
      title,
      status: 'pending',
      enabled: true,
      children: entries,
    },
  };
  ensureUniqueTreeIds(doc.root);
  return doc;
}

export function extractJsonFromAiReply(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('AI 未返回 JSON 内容');
  const fenced = raw.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error('无法从 AI 回复中解析出合法的冒烟测试用例树 JSON');
  }
}

export function buildTreeFromParentCases(parsed, fallbackTitle) {
  if (!parsed || typeof parsed !== 'object') return null;

  // Already a structured tree or entries payload
  if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
    const tree = normalizeGeneratedTree(parsed, fallbackTitle);
    return tree.root.children.length > 0 ? tree : null;
  }
  if (Array.isArray(parsed.root?.children) && parsed.root.children.length > 0) {
    const tree = normalizeGeneratedTree(parsed, fallbackTitle);
    return tree.root.children.length > 0 ? tree : null;
  }

  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) {
    return null;
  }

  const byEntry = new Map();
  for (const c of parsed.cases) {
    if (!c || typeof c !== 'object') continue;
    const title = String(c.title || c.name || '未命名场景').trim();
    const parts = title.split(/[-—/→]/);
    const entryName =
      String(c.entry || '').trim() ||
      (parts.length > 1 ? parts[0].replace(/^【[^】]+】/, '').trim() || '主入口' : '主入口');
    if (!byEntry.has(entryName)) {
      byEntry.set(entryName, []);
    }
    byEntry.get(entryName).push({
      title,
      precondition: c.precondition || c.description || '',
      ...(Array.isArray(c.flow) ? { flow: c.flow } : {}),
      steps: c.steps || c.action || '',
      expected: c.expected || c.assert || c.asserts || '',
    });
  }
  const entries = Array.from(byEntry.entries()).map(([entryTitle, cases]) => ({
    title: entryTitle,
    cases,
  }));
  const tree = normalizeGeneratedTree({ title: fallbackTitle, entries }, fallbackTitle);
  return tree.root.children.length > 0 ? tree : null;
}

const TARGET_TYPE_GUIDANCE = {
  auto: {
    role: '经验丰富的 QA 冒烟测试工程师',
    entryExample: '模块 / 页面 / 命令入口（例如：主界面 → 设置弹窗，或 CLI 主命令）',
    entryDesc: '如何进入该功能入口或触发条件',
    caseExample: '核心正向主流程验证',
    preconditionExample: '执行前的可见前置条件（如：已启动本地服务 / 已准备测试目录，可选）',
    step1: '执行一个明确的用户操作（点击按钮、输入内容、运行命令或发起请求）',
    assert1: '界面状态、返回值或输出文件符合预期，无报错异常',
    step2: '继续触发核心交互或边界输入',
    assert2: '结果展示正确且交互可恢复，不影响后续操作',
    surfaceHint: '根据项目与改动上下文自动判断测试界面（Web / 桌面应用 / 移动端 / CLI / API），确保每一步都是外部可直接执行和观察的行为。',
  },
  web: {
    role: '黑盒 Web UI 冒烟测试工程师',
    entryExample: 'Web 页面路径（例如：首页 → 登录弹窗 / 列表页 → 详情抽屉）',
    entryDesc: '从目标 URL 进入该界面的操作路径',
    caseExample: '核心页面渲染与主流程提交',
    preconditionExample: '如：服务已启动且页面可访问（可选）',
    step1: '在浏览器中打开目标页面并点击主操作按钮',
    assert1: '弹窗或目标区域正常显示，无白屏、遮挡或控制台报错',
    step2: '填写合法表单内容并点击提交',
    assert2: '提示成功且页面数据立即更新为最新状态',
    surfaceHint: '所有步骤与断言基于浏览器屏幕可见内容与点击/输入/滚动交互。',
  },
  desktop: {
    role: '黑盒桌面端应用冒烟测试工程师',
    entryExample: '应用窗口与菜单路径（例如：主窗口 → 工具栏 → 偏好设置）',
    entryDesc: '从桌面应用启动后进入目标功能的方式',
    caseExample: '核心功能触发与状态持久化',
    preconditionExample: '如：应用已启动并打开测试工作区（可选）',
    step1: '打开目标面板并触发核心操作',
    assert1: '界面反馈正确，布局无错位或截断',
    step2: '关闭并重新打开面板或应用',
    assert2: '刚修改的状态被正确保留',
    surfaceHint: '所有步骤与断言基于桌面端窗口、菜单、快捷键与可见反馈。',
  },
  mobile: {
    role: '黑盒移动端真机冒烟测试工程师',
    entryExample: 'App 界面入口路径（例如：首页 → 搜索页 → 结果详情页）',
    entryDesc: '从 App 首页逐步点击进入该界面的方式',
    caseExample: '主路径浏览与交互验证',
    preconditionExample: '如：已登录普通测试账号（可选）',
    step1: '在当前页面滑动浏览并点击目标入口',
    assert1: '目标页面加载完整，文字与图标无截断、无重叠',
    step2: '点击返回按钮回到上一页',
    assert2: '上一页状态与滚动位置正常，无闪退或卡死',
    surfaceHint: '所有步骤与断言必须基于移动端屏幕可见内容与点滑手势。',
  },
  cli: {
    role: 'CLI 与开发者工具冒烟测试工程师',
    entryExample: '子命令 / 使用场景入口（例如：初始化命令 / 生成与校验命令）',
    entryDesc: '执行该命令的工作目录与前置环境',
    caseExample: '默认参数执行主流程并校验产物',
    preconditionExample: '如：已准备干净的临时工作目录（可选）',
    step1: '使用默认参数运行核心命令',
    assert1: '命令以退出码 0 结束，stdout 输出合法结果且预期产物文件已生成',
    step2: '传入缺失或非法参数再次运行命令',
    assert2: '返回非 0 退出码并在 stderr 输出清晰可读的错误提示',
    surfaceHint: '所有步骤与断言聚焦命令调用、参数行为、退出码、标准输出/错误及落盘文件变化。',
  },
  api: {
    role: '接口与服务冒烟测试工程师',
    entryExample: '服务接口分组（例如：核心资源读写接口 / 健康检查接口）',
    entryDesc: '调用该接口所需的服务地址与前置鉴权方式',
    caseExample: '正常请求创建与查询闭环',
    preconditionExample: '如：本地服务已启动且端口就绪（可选）',
    step1: '发送合法参数请求创建或更新目标资源',
    assert1: '返回 2xx 状态码及完整响应结构，字段值符合预期',
    step2: '使用非法参数或不存在的 ID 发起请求',
    assert2: '返回明确的 4xx 错误码和可读错误信息，服务不崩溃',
    surfaceHint: '所有步骤与断言聚焦请求输入、状态码、响应内容与可观察的持久化状态变化。',
  },
};

export function buildSmokePrompt({
  featureName,
  targetType = 'auto',
  userPrompt,
  projectDocs,
  gitSummary,
  parentText,
}) {
  const g = TARGET_TYPE_GUIDANCE[targetType] || TARGET_TYPE_GUIDANCE.auto;

  return `你是一名${g.role}。请根据以下项目与改动背景，输出一份**精炼、可执行、黑盒视角**的分层**冒烟测试用例树** JSON（仅覆盖核心主路径与关键风险边界，避免冗长枚举）。

## 测试目标信息
- 功能 / 工具名称: ${featureName || '(请从下方上下文推断)'}
- 目标形态: ${targetType}
${userPrompt ? `\n## 补充测试重点\n${userPrompt}` : ''}
${projectDocs ? `\n## 项目与规格参考（仅用于理解功能行为，不要照搬内部实现细节）\n${projectDocs}` : ''}
${gitSummary ? `\n## 仓库改动上下文\n${gitSummary}` : ''}
${parentText ? `\n## 上游节点输出参考\n${parentText.slice(0, 5000)}` : ''}

## 输出格式（严格仅输出一个 JSON 对象，可用 \`\`\`json 代码块包裹）
\`\`\`json
{
  "title": "${featureName ? `${featureName} 冒烟用例` : '冒烟测试用例'}",
  "entries": [
    {
      "title": "${g.entryExample}",
      "description": "${g.entryDesc}",
      "cases": [
        {
          "title": "${g.caseExample}",
          "precondition": "${g.preconditionExample}",
          "flow": [
            { "kind": "step", "title": "${g.step1}" },
            { "kind": "assert", "title": "${g.assert1}" },
            { "kind": "step", "title": "${g.step2}" },
            { "kind": "assert", "title": "${g.assert2}" }
          ]
        }
      ]
    }
  ]
}
\`\`\`

## 冒烟用例硬性约束
1. **聚焦冒烟主干，精炼不冗余**：
   - 优先覆盖核心主流程（Happy Path）、本次改动直接影响的功能以及最关键的异常/边界降级场景；
   - 控制在合理规模（通常 1~5 个入口，每个入口 1~4 个高价值场景），避免堆砌低价值重复用例。
2. **黑盒与外部可验证视角**：
   - ${g.surfaceHint}
   - 不要照搬内部私有变量名、内部函数名或实现细节；所有描述应能直接指导人工验收或下游自动化工具执行。
3. **步骤原子化、分层清晰**：
   - 严格按「**入口（entry） → 场景（case） → 操作步骤（step） + 预期断言（assert）**」组织；
   - 每条 \`step\` 只写一个明确动作，每条 \`assert\` 只写一条明确可验证的结果。
4. **断言紧跟所验证的步骤（\`flow\` 有序穿插）**：
   - 自动化会严格按 \`flow\` 顺序执行；验证某个状态的断言必须写在离开当前状态的下一步操作**之前**；
   - 「观察 / 查看 / 确认 / 检查 xxx」不是操作，必须直接写成 \`assert\`，禁止写成 \`step\`。
`;
}

export function serializeTreeForPrompt(tree) {
  const entries = (tree?.root?.children || []).map((entry) => ({
    id: entry.id,
    title: entry.title,
    ...(entry.description ? { description: entry.description } : {}),
    cases: (entry.children || []).map((c) => ({
      id: c.id,
      title: c.title,
      ...(c.description ? { precondition: c.description } : {}),
      flow: (c.children || []).map((leaf) => ({
        id: leaf.id,
        kind: leaf.kind === 'assert' ? 'assert' : 'step',
        title: leaf.title,
      })),
    })),
  }));
  return {
    title: tree?.title || tree?.root?.title || '冒烟测试用例',
    entries,
  };
}

export function findTreeNodeWithContext(root, targetNodeId) {
  if (!root || !targetNodeId) return null;
  if (root.id === targetNodeId) {
    return { node: root, kind: 'root', entryId: null, caseId: null };
  }
  for (const entry of root.children || []) {
    if (entry.id === targetNodeId) {
      return { node: entry, kind: 'entry', entryId: entry.id, caseId: null };
    }
    for (const cNode of entry.children || []) {
      if (cNode.id === targetNodeId) {
        return { node: cNode, kind: 'case', entryId: entry.id, caseId: cNode.id };
      }
      for (const leaf of cNode.children || []) {
        if (leaf.id === targetNodeId) {
          return { node: leaf, kind: leaf.kind || 'step', entryId: entry.id, caseId: cNode.id };
        }
      }
    }
  }
  return null;
}

export function buildRefinePrompt({
  featureName,
  targetType = 'auto',
  existingTree,
  userMessage,
  targetNodeId,
  targetNodeTitle,
  targetNodePath,
  projectDocs,
  gitSummary,
}) {
  const compactTree = serializeTreeForPrompt(existingTree);
  const foundTarget =
    targetNodeId && targetNodeId !== 'root'
      ? findTreeNodeWithContext(existingTree?.root, targetNodeId)
      : null;

  const scopeSection =
    targetNodeId && targetNodeId !== 'root'
      ? `\n## 局部修改作用域（务必严格遵守）\n- 目标节点 ID: \`${targetNodeId}\`\n- 目标节点层级: ${foundTarget?.kind || 'branch'}\n- 目标节点标题: ${targetNodeTitle || foundTarget?.node?.title || '(未知)'}${targetNodePath ? `\n- 节点路径: ${targetNodePath}` : ''}\n- **要求**：本次仅针对该目标节点及其子分支按用户要求进行增删改/拆分；**禁止改动或删除其他无关入口与场景**，并完整保留所有未改动节点的原始 \`id\` 与内容。\n`
      : `\n## 修改作用域\n- 本次作用于整棵冒烟测试用例树，按用户要求增量调整。\n- **务必保留所有未改动节点的原始 \`id\`**，仅对新增节点分配新 \`id\`（避免无谓改动未涉及的场景）。\n`;

  return `你是一名经验丰富的 QA 冒烟测试工程师。请根据用户的二次修改指令，在**当前最新冒烟用例树**的基础上进行精准增量更新，并输出更新后的完整测试用例树 JSON。

## 测试目标信息
- 功能 / 工具名称: ${featureName || '(请参考当前用例树)'}
- 目标形态: ${targetType}

## 用户本次修改指令
${userMessage}
（提示：若指令中包含本地图片文件路径，请先参考图片内容再更新对应的断言或步骤。）
${scopeSection}
## 当前最新冒烟用例树（唯一真相源，含用户可能刚在导图中的手动修改）
\`\`\`json
${JSON.stringify(compactTree, null, 2)}
\`\`\`
${projectDocs ? `\n## 项目与规格参考\n${projectDocs.slice(0, 6000)}` : ''}
${gitSummary ? `\n## 仓库改动上下文\n${gitSummary}` : ''}

## 输出格式（严格仅输出一个 JSON 对象，可用 \`\`\`json 代码块包裹）
\`\`\`json
{
  "title": "${compactTree.title}",
  "entries": [
    {
      "id": "保留原 id 或新增如 entry-2",
      "title": "入口名称",
      "description": "进入方式（可选）",
      "cases": [
        {
          "id": "保留原 id 或新增如 entry-1-case-2",
          "title": "验证场景名称",
          "precondition": "前置条件（可选）",
          "flow": [
            { "id": "保留原 id 或新增", "kind": "step", "title": "原子操作步骤" },
            { "id": "保留原 id 或新增", "kind": "assert", "title": "明确可验证的预期结果" }
          ]
        }
      ]
    }
  ]
}
\`\`\`

## 增量编辑硬性约束
1. **严格保持未改动节点的原始 \`id\` 与内容不变**，仅修改用户要求变更的部分。
2. **保持外部可验证的黑盒表述**，避免照搬内部实现细节。
3. **断言必须紧跟在它所验证的操作步骤之后（\`flow\` 有序穿插）**，「观察/查看/确认/检查 xxx」必须写成 \`assert\`。
4. 必须输出完整的 \`entries\` 结构（不要用省略号代替未改动分支）。
`;
}

export function mergeRefinedTree(existingTree, generatedTree, options = {}) {
  const targetNodeId =
    options.targetNodeId && options.targetNodeId !== 'root' ? options.targetNodeId : '';
  const merged = cloneNodeDeep(generatedTree);

  // Scope safety net: if AI only returned the targeted entry/case instead of the full tree,
  // splice the updated branch back into existingTree so untouched sibling branches are preserved.
  if (targetNodeId && existingTree?.root?.children?.length > 0) {
    const targetInfo = findTreeNodeWithContext(existingTree.root, targetNodeId);
    const existingEntries = existingTree.root.children || [];
    const nextEntries = merged.root.children || [];

    if (targetInfo?.kind === 'entry' && existingEntries.length > 1 && nextEntries.length === 1) {
      const onlyNextEntry = nextEntries[0];
      const matchesTarget =
        onlyNextEntry.id === targetInfo.entryId || onlyNextEntry.title === targetInfo.node.title;
      if (matchesTarget) {
        merged.root.children = existingEntries.map((entry) =>
          entry.id === targetInfo.entryId ? onlyNextEntry : cloneNodeDeep(entry)
        );
      }
    } else if (
      (targetInfo?.kind === 'case' ||
        targetInfo?.kind === 'step' ||
        targetInfo?.kind === 'assert') &&
      targetInfo.entryId
    ) {
      const existingEntry = existingEntries.find((e) => e.id === targetInfo.entryId);
      if (existingEntry && existingEntries.length > 1 && nextEntries.length === 1) {
        const onlyNextEntry = nextEntries[0];
        if (onlyNextEntry.id === existingEntry.id || onlyNextEntry.title === existingEntry.title) {
          const existingCases = existingEntry.children || [];
          const nextCases = onlyNextEntry.children || [];
          let splicedEntry = onlyNextEntry;
          if (existingCases.length > 1 && nextCases.length === 1 && targetInfo.caseId) {
            const onlyCase = nextCases[0];
            splicedEntry = {
              ...cloneNodeDeep(existingEntry),
              children: existingCases.map((c) =>
                c.id === targetInfo.caseId ? onlyCase : cloneNodeDeep(c)
              ),
            };
          }
          merged.root.children = existingEntries.map((entry) =>
            entry.id === existingEntry.id ? splicedEntry : cloneNodeDeep(entry)
          );
        }
      } else if (existingEntry && nextEntries.length === existingEntries.length) {
        const nextEntry = nextEntries.find(
          (e) => e.id === existingEntry.id || e.title === existingEntry.title
        );
        const existingCases = existingEntry.children || [];
        if (
          nextEntry &&
          existingCases.length > 1 &&
          (nextEntry.children || []).length === 1 &&
          targetInfo.caseId
        ) {
          const onlyCase = nextEntry.children[0];
          nextEntry.children = existingCases.map((c) =>
            c.id === targetInfo.caseId ? onlyCase : cloneNodeDeep(c)
          );
        }
      }
    }
  }

  // Carry over enabled flags and execution state from matching node IDs in existingTree
  const existingById = new Map();
  const indexExisting = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.id) existingById.set(node.id, node);
    if (Array.isArray(node.children)) node.children.forEach(indexExisting);
  };
  if (existingTree?.root) {
    indexExisting(existingTree.root);
  }

  const preserveRuntime = (node) => {
    const prev = existingById.get(node.id);
    if (prev) {
      if (prev.enabled === false) {
        node.enabled = false;
      }
      if (prev.title === node.title && (prev.kind || '') === (node.kind || '')) {
        if (prev.status) node.status = prev.status;
        if (typeof prev.durationMs === 'number') node.durationMs = prev.durationMs;
        if (prev.startedAt) node.startedAt = prev.startedAt;
        if (prev.finishedAt) node.finishedAt = prev.finishedAt;
        if (prev.error) node.error = prev.error;
        if (prev.note) node.note = prev.note;
        if (prev.screenshotPath) node.screenshotPath = prev.screenshotPath;
        if (prev.reportPath) node.reportPath = prev.reportPath;
        if (prev.logSnippet) node.logSnippet = prev.logSnippet;
      }
    }
    if (Array.isArray(node.children)) {
      node.children.forEach(preserveRuntime);
    }
  };
  preserveRuntime(merged.root);
  ensureUniqueTreeIds(merged.root);
  merged.updatedAt = new Date().toISOString();
  return merged;
}

export function parseSmokeArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  let idx = 0;
  let subcommand = 'generate';
  if (args[0] && !args[0].startsWith('-')) {
    const first = args[0].trim().toLowerCase();
    if (
      first === 'generate' ||
      first === 'reuse' ||
      first === 'refine' ||
      first === 'follow-up' ||
      first === 'help'
    ) {
      subcommand = first === 'follow-up' ? 'refine' : first;
      idx = 1;
    }
  }

  const opts = {
    subcommand,
    help: subcommand === 'help',
    mode:
      subcommand === 'reuse'
        ? 'reuse'
        : subcommand === 'refine'
          ? 'refine'
          : 'ai',
    cwd: '',
    name: '',
    targetType: 'auto',
    specFile: '',
    treeFile: '',
    prompt: '',
    message: '',
    targetNodeId: '',
    targetNodeTitle: '',
    targetNodePath: '',
    parentOutputFile: '',
    aiProvider: 'agent',
    aiProfile: '',
    aiModel: '',
    aiCmd: '',
    aiThreadId: '',
    resetStatus: false,
    dryRun: false,
  };

  const take = (flag) => {
    if (idx + 1 >= args.length) throw new Error(`参数 ${flag} 缺少值`);
    idx += 1;
    return args[idx];
  };

  for (; idx < args.length; idx += 1) {
    const token = args[idx];
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    const eq = token.indexOf('=');
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inline = eq > 0 ? token.slice(eq + 1) : undefined;
    const val = () => (inline !== undefined ? inline : take(flag));

    switch (flag) {
      case '--mode':
        opts.mode = val().trim().toLowerCase();
        break;
      case '--cwd':
      case '-C':
        opts.cwd = val();
        break;
      case '--name':
      case '--title':
        opts.name = val().trim();
        break;
      case '--target-type':
      case '--target':
        opts.targetType = val().trim().toLowerCase();
        break;
      case '--spec-file':
      case '--doc':
        opts.specFile = val().trim();
        break;
      case '--tree-file':
        opts.treeFile = val().trim();
        break;
      case '--prompt':
        opts.prompt = val();
        break;
      case '--message':
      case '-m':
        opts.message = val();
        break;
      case '--target-node-id':
        opts.targetNodeId = val().trim();
        break;
      case '--target-node-title':
        opts.targetNodeTitle = val().trim();
        break;
      case '--target-node-path':
        opts.targetNodePath = val().trim();
        break;
      case '--parent-output-file':
        opts.parentOutputFile = val();
        break;
      case '--ai-provider':
        opts.aiProvider = val().trim().toLowerCase();
        break;
      case '--ai-profile':
        opts.aiProfile = val().trim();
        break;
      case '--ai-model':
        opts.aiModel = val().trim();
        break;
      case '--ai-cmd':
        opts.aiCmd = val();
        break;
      case '--ai-thread-id':
      case '--ai-session-id':
      case '--thread-id':
        opts.aiThreadId = val().trim();
        break;
      case '--reset-status':
        opts.resetStatus = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }

  if (!opts.help && !VALID_MODES.has(opts.mode)) {
    throw new Error(`不支持的 --mode "${opts.mode}"（可选: ai, reuse, refine）`);
  }
  if (!opts.help && !VALID_TARGET_TYPES.has(opts.targetType)) {
    throw new Error(
      `不支持的 --target-type "${opts.targetType}"（可选: auto, web, desktop, mobile, cli, api）`
    );
  }
  return opts;
}

function writeTreeAtomic(filePath, tree, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fsImpl.writeFileSync(tmp, `${JSON.stringify(tree, null, 2)}\n`, 'utf-8');
  fsImpl.renameSync(tmp, filePath);
}

async function isBinaryAvailable(bin, deps = {}) {
  if (typeof deps.checkBinary === 'function') {
    return Boolean(await deps.checkBinary(bin));
  }
  if (typeof deps.execCmd !== 'function') {
    return true;
  }
  const checker = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = await deps.execCmd(checker, [bin], {
      allowNonZero: true,
      forwardStderr: false,
      timeoutMs: 5000,
    });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

function parseAgentCliResult(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return obj;
    }
  } catch {
    // Not JSON
  }
  return null;
}

export async function runSmokeTestcase(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const homeDir = deps.homeDir || os.homedir();
  const envRef = deps.env || process.env;
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  const cwd = path.resolve(expandHome(opts.cwd || process.cwd(), homeDir));
  const baseName = path.basename(cwd);
  const featureName = opts.name || baseName || '冒烟用例';
  const defaultTreePath = path.join(
    cwd,
    '.tmind-testcases',
    `${slugify(featureName, 'smoke-testcase')}.tree.json`
  );
  const treeFile = opts.treeFile
    ? path.resolve(cwd, expandHome(opts.treeFile, homeDir))
    : defaultTreePath;

  const existingTree = fsImpl.existsSync(treeFile)
    ? (() => {
        try {
          return JSON.parse(fsImpl.readFileSync(treeFile, 'utf-8'));
        } catch {
          return null;
        }
      })()
    : null;

  let resolvedAiProvider = (opts.aiProvider || 'agent').trim().toLowerCase();
  let resolvedAiBackend = '';
  let resolvedAiModel = opts.aiModel || '';
  let resolvedAiThreadId = opts.aiThreadId || '';

  const runAiGeneration = async ({
    provider,
    prompt,
    fallbackTitle,
    parentParsed,
    resumeThreadId,
    actionLabel,
  }) => {
    if (provider === 'custom') {
      if (!opts.aiCmd) {
        throw new Error('选择 --ai-provider custom 时必须提供 --ai-cmd');
      }
      log(`[smoke-testcase] 调用自定义 AI 命令${actionLabel}...`);
      const res = await deps.execShell(opts.aiCmd, {
        cwd,
        env: {
          ...envRef,
          SMOKE_TESTCASE_PROMPT: prompt,
          SMOKE_TESTCASE_NAME: featureName,
          SMOKE_TESTCASE_TARGET_TYPE: opts.targetType,
        },
        input: prompt,
        forwardStderr: true,
        allowNonZero: true,
      });
      if (res.exitCode !== 0) {
        throw new Error(
          `自定义 AI 命令${actionLabel}失败（退出码 ${res.exitCode}）: ${(res.stderr || res.stdout).trim()}`
        );
      }
      const parsed = extractJsonFromAiReply(res.stdout);
      const tree = normalizeGeneratedTree(parsed, fallbackTitle);
      if (tree.root.children.length === 0) {
        throw new Error('自定义 AI 命令返回的冒烟用例树为空');
      }
      return { tree, threadId: '', backend: 'custom', model: '' };
    }

    const hasAgentCli = await isBinaryAvailable('agent-cli', deps);
    if (!hasAgentCli) {
      throw new Error(
        '需要统一 Agent CLI "agent-cli"（或改用 --ai-provider custom / none）。请先安装：npm install -g ./plugins/tools/agent-cli'
      );
    }

    const execAgentCli = async (threadId) => {
      const args = ['run', '--caller', 'smoke-testcase', '--cwd', cwd, '--prompt', '-', '--json'];
      if (provider && provider !== 'agent') {
        args.push('--backend', provider);
      }
      if (opts.aiProfile) args.push('--profile', opts.aiProfile);
      if (opts.aiModel) args.push('--model', opts.aiModel);
      if (threadId) args.push('--thread', threadId);
      return deps.execCmd('agent-cli', args, {
        cwd,
        env: envRef,
        input: prompt,
        forwardStderr: true,
        allowNonZero: true,
      });
    };

    log(
      resumeThreadId
        ? `[smoke-testcase] 调用 agent-cli (${provider}) 继续会话 (${resumeThreadId.slice(0, 8)}…) ${actionLabel}...`
        : `[smoke-testcase] 调用统一 agent-cli (${provider}) ${actionLabel}...`
    );

    let res = await execAgentCli(resumeThreadId);
    if (res.exitCode !== 0 && resumeThreadId) {
      log('[smoke-testcase] 会话续接失败，自动切换为基于当前最新用例树的无状态更新...');
      res = await execAgentCli('');
    }

    const agentJson = parseAgentCliResult(res.stdout);
    const failed = res.exitCode !== 0 || (agentJson && agentJson.ok === false);
    if (failed) {
      const fallback = parentParsed ? buildTreeFromParentCases(parentParsed, fallbackTitle) : null;
      if (fallback) {
        log('[smoke-testcase] agent-cli 失败，自动降级使用上游用例构建树...');
        return { tree: fallback, threadId: '', backend: 'parent-fallback', model: '' };
      }
      const errDetail = agentJson?.error || (res.stderr || res.stdout).trim();
      throw new Error(`agent-cli ${actionLabel}失败（退出码 ${res.exitCode}）: ${errDetail}`);
    }

    const replyText =
      typeof agentJson?.reply === 'string' && agentJson.reply.trim() ? agentJson.reply : res.stdout;
    const parsed = extractJsonFromAiReply(replyText);
    const tree = normalizeGeneratedTree(parsed, fallbackTitle);
    if (tree.root.children.length === 0) {
      throw new Error('AI 返回的冒烟用例树为空，请补充更明确的需求描述后重试');
    }

    return {
      tree,
      threadId: typeof agentJson?.threadId === 'string' ? agentJson.threadId : '',
      backend: typeof agentJson?.backend === 'string' ? agentJson.backend : provider,
      model: typeof agentJson?.model === 'string' ? agentJson.model : opts.aiModel || '',
    };
  };

  let tree = null;

  if (opts.mode === 'reuse') {
    if (!existingTree) {
      throw new Error(`未找到已有本地用例树文件: ${treeFile}，请先使用 ai 模式生成`);
    }
    tree = cloneNodeDeep(existingTree);
    if (opts.resetStatus) {
      const resetNode = (n) => {
        delete n.error;
        delete n.durationMs;
        delete n.startedAt;
        delete n.finishedAt;
        delete n.logSnippet;
        delete n.screenshotPath;
        delete n.reportPath;
        delete n.note;
        n.status = n.enabled === false ? 'skipped' : 'pending';
        if (Array.isArray(n.children)) n.children.forEach(resetNode);
      };
      if (tree.root) resetNode(tree.root);
      tree.updatedAt = new Date().toISOString();
    }
    if (!opts.dryRun && opts.resetStatus) {
      writeTreeAtomic(treeFile, tree, fsImpl);
      log(`[smoke-testcase] 已重置本地冒烟用例执行状态: ${treeFile}`);
    } else {
      log(`[smoke-testcase] 复用本地冒烟用例树: ${treeFile}`);
    }
  } else if (opts.mode === 'refine') {
    if (!existingTree) {
      throw new Error(`未找到已有本地用例树文件: ${treeFile}，请先生成冒烟用例后再对话更新`);
    }
    const userMessage = String(opts.message || opts.prompt || envRef.TMIND_INPUT || '').trim();
    if (!userMessage) {
      throw new Error('对话更新冒烟用例需要提供修改指令（--message）');
    }
    const targetNodeId = String(opts.targetNodeId || envRef.TMIND_TREE_NODE_ID || '').trim();
    const targetNodeTitle = String(
      opts.targetNodeTitle || envRef.TMIND_TREE_NODE_TITLE || ''
    ).trim();
    const targetNodePath = String(opts.targetNodePath || envRef.TMIND_TREE_NODE_PATH || '').trim();

    const projectDocs = collectProjectDocsSummary(cwd, opts.specFile, fsImpl, homeDir);
    const gitCtx = await collectGitContext(cwd, deps.execGit);

    const fallbackTitle = existingTree.title || `${featureName} 冒烟用例`;
    const prompt = buildRefinePrompt({
      featureName,
      targetType: opts.targetType,
      existingTree,
      userMessage,
      targetNodeId,
      targetNodeTitle,
      targetNodePath,
      projectDocs,
      gitSummary: gitCtx.summary,
    });

    if (opts.dryRun) {
      const stats = computeTreeCounts(existingTree);
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          ok: true,
          mode: opts.mode,
          dryRun: true,
          name: featureName,
          targetType: opts.targetType,
          summary: `[预演] ${featureName} 冒烟用例更新`,
          cwd,
          treeViewFile: treeFile,
          testcaseTreeFile: treeFile,
          promptPreview: prompt.slice(0, 2000),
          stats,
        },
      };
    }

    const provider =
      !resolvedAiProvider || resolvedAiProvider === 'none' ? 'agent' : resolvedAiProvider;
    resolvedAiProvider = provider;

    if (targetNodeId && targetNodeId !== 'root') {
      log(`[smoke-testcase] 局部更新目标: ${targetNodeTitle || targetNodeId}`);
    }
    const aiOut = await runAiGeneration({
      provider,
      prompt,
      fallbackTitle,
      parentParsed: null,
      resumeThreadId: opts.aiThreadId || '',
      actionLabel: '增量更新冒烟用例树',
    });
    tree = mergeRefinedTree(existingTree, aiOut.tree, { targetNodeId });
    resolvedAiBackend = aiOut.backend || provider;
    if (aiOut.model) resolvedAiModel = aiOut.model;
    if (aiOut.threadId) resolvedAiThreadId = aiOut.threadId;

    writeTreeAtomic(treeFile, tree, fsImpl);
    log(`[smoke-testcase] 本地冒烟用例已更新: ${treeFile}`);
  } else {
    // AI generate mode
    const parentCtx = readParentContextText(opts.parentOutputFile, fsImpl);
    const projectDocs = collectProjectDocsSummary(cwd, opts.specFile, fsImpl, homeDir);
    const gitCtx = await collectGitContext(cwd, deps.execGit);

    const fallbackTitle = `${featureName} 冒烟用例`;
    const prompt = buildSmokePrompt({
      featureName,
      targetType: opts.targetType,
      userPrompt: opts.prompt,
      projectDocs,
      gitSummary: gitCtx.summary,
      parentText: parentCtx.raw,
    });

    if (opts.dryRun) {
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          ok: true,
          mode: opts.mode,
          dryRun: true,
          name: featureName,
          targetType: opts.targetType,
          summary: `[预演] ${featureName} 冒烟用例`,
          cwd,
          treeViewFile: treeFile,
          testcaseTreeFile: treeFile,
          promptPreview: prompt.slice(0, 2000),
          stats: computeTreeCounts(existingTree),
        },
      };
    }

    const provider = resolvedAiProvider || 'agent';
    if (provider === 'none') {
      tree = buildTreeFromParentCases(parentCtx.parsed, fallbackTitle);
      if (!tree) {
        throw new Error('关闭 AI 时需要上游节点提供结构化 cases / entries 输出，或切换为 ai / reuse 模式');
      }
      resolvedAiBackend = 'none';
    } else {
      const aiOut = await runAiGeneration({
        provider,
        prompt,
        fallbackTitle,
        parentParsed: parentCtx.parsed,
        resumeThreadId: '',
        actionLabel: '生成冒烟用例树',
      });
      tree = aiOut.tree;
      resolvedAiBackend = aiOut.backend || provider;
      if (aiOut.model) resolvedAiModel = aiOut.model;
      if (aiOut.threadId) resolvedAiThreadId = aiOut.threadId;
    }

    writeTreeAtomic(treeFile, tree, fsImpl);
    log(`[smoke-testcase] 本地冒烟用例已写入: ${treeFile}`);
  }

  const stats = computeTreeCounts(tree);
  return {
    exitCode: EXIT_CODES.OK,
    result: {
      ok: true,
      mode: opts.mode,
      dryRun: opts.dryRun,
      name: featureName,
      targetType: opts.targetType,
      summary: `${featureName} 冒烟用例（${stats.entries} 入口 · ${stats.cases} 场景 · ${stats.leaves} 步）`,
      cwd,
      treeViewFile: treeFile,
      testcaseTreeFile: treeFile,
      ...(resolvedAiProvider && resolvedAiProvider !== 'none'
        ? { aiProvider: resolvedAiProvider }
        : {}),
      ...(resolvedAiBackend ? { aiBackend: resolvedAiBackend } : {}),
      ...(resolvedAiModel ? { aiModel: resolvedAiModel } : {}),
      ...(resolvedAiThreadId ? { aiThreadId: resolvedAiThreadId } : {}),
      stats,
    },
  };
}
