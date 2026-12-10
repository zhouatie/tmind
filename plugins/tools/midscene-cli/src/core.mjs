import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  VALID_RUNNERS,
  expandHome,
  readConfig,
  resolveRuntimeEnv,
  toBool,
  writeConfig,
} from './config.mjs';
import { formatDeviceOptions, listAndroidDevices } from './devices.mjs';
import { buildQuickYaml, extractYamlFromAiOutput, slugifyName } from './yaml.mjs';
import {
  extractSelectedExecutionUnits,
  markTreeNode,
  prepareIsolatedRunTree,
  readTreeFile,
  resetTreeStatuses,
  summarizeTree,
} from './tree.mjs';
import { extractHumanError, parseMidsceneHtmlReport } from './report-parser.mjs';

export const EXIT_CODES = {
  OK: 0,
  RUN_FAILED: 1,
  INVALID_INPUT: 2,
  CONFIG_MISSING: 3,
  TOOL_MISSING: 4,
};

export const VALID_MODES = new Set(['yaml', 'quick', 'ai-gen']);
export const VALID_PLATFORMS = new Set(['web', 'android', 'ios']);

export function formatHelp() {
  return `midscene-cli — 面向 tmind 的通用 Midscene.js 视觉自动化测试 CLI

用法:
  midscene-cli run [options]
  midscene-cli devices [--format json|options] [--include-auto]
  midscene-cli tree mark --file <path> --node <id> --status <status> [--error ...] [--note ...] [--screenshot ...] [--duration-ms ...] [--cascade]
  midscene-cli tree reset --file <path>
  midscene-cli tree summary --file <path>
  midscene-cli config read-form
  midscene-cli config write-form [options]
  midscene-cli config show

run 选项:
  --mode <mode>                  执行模式：yaml（默认，运行已有 YAML/配置）| quick（自然语言快速测试）| ai-gen（AI 生成 YAML 并运行）
  --platform <platform>          目标端：web（默认）| android | ios
  --cwd, -C <dir>                工作目录（默认当前目录）
  --files <path-or-glob>         yaml 模式：YAML 文件、目录或 glob（支持逗号分隔）
  --config <file>                yaml 模式：Midscene 配置文件（如 midscene.config.ts / config.yaml）
  --project <name>               midscene-test 模式：指定 project 名称
  --runner <runner>              执行器：auto（默认）| midscene | midscene-test
  --url <url>                    Web 目标页面 URL（quick / ai-gen）
  --app <package-or-bundle>      Android 包名 / Intent 或 iOS Bundle ID（quick / ai-gen）
  --device <id>                  Android 设备序列号（adb）或 iOS UDID
  --wda-host <host>              iOS WebDriverAgent Host（可选）
  --wda-port <port>              iOS WebDriverAgent Port（可选）
  --viewport <WxH>               Web 视口尺寸，如 1280x800（可选）
  --task-name <name>             任务名称（quick / ai-gen）
  --steps <text>                 自然语言步骤（每行一条，支持 assert:/wait:/tap:/query:/sleep: 前缀）
  --assert <text>                视觉断言（每行一条，自动追加为 aiAssert）
  --save-yaml <path>             quick / ai-gen 生成 YAML 的落盘路径（可选）
  --parent-output-file <file>    可选：上游节点 stdout 输出文件（步骤留空时自动承接）
  --ai-provider <provider>       ai-gen 模式：agent（默认）| t3 | claude | codex | custom
  --ai-profile <profile>         ai-gen 模式：agent-cli 模型档位
  --ai-model <model>             ai-gen 模式：agent-cli 指定模型
  --ai-cmd <cmd>                 ai-gen 模式：自定义生成命令（stdout 输出 YAML）
  --headed                       Web 有头浏览器模式
  --headless                     强制 Web 无头模式
  --concurrent <n>               并发执行数
  --continue-on-error            出错时继续执行其余用例
  --keep-window                  结束后保留浏览器窗口
  --share-browser-context        跨任务共享浏览器上下文
  --cache / --no-cache           是否开启 Midscene 缓存
  --cache-id <id>                自定义缓存 ID
  --run-dir <dir>                自定义 MIDSCENE_RUN_DIR 产物目录
  --open-report                  执行结束后在系统默认浏览器打开最新 HTML 报告
  --model-base-url <url>         临时覆盖 MIDSCENE_MODEL_BASE_URL
  --model-api-key <key>          临时覆盖 MIDSCENE_MODEL_API_KEY
  --model-name <name>            临时覆盖 MIDSCENE_MODEL_NAME
  --model-family <family>        临时覆盖 MIDSCENE_MODEL_FAMILY
  --dry-run                      仅预演生成的 YAML、命令与脱敏环境，不实际执行
  -h, --help                     显示帮助信息
`;
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0) {
    return { command: 'help', help: true };
  }

  let idx = 0;
  let command = 'run';
  let subcommand = '';

  if (!args[0].startsWith('-')) {
    const first = args[0].trim().toLowerCase();
    if (
      first === 'run' ||
      first === 'devices' ||
      first === 'config' ||
      first === 'tree' ||
      first === 'help'
    ) {
      command = first;
      idx = 1;
      if ((command === 'config' || command === 'tree') && args[idx] && !args[idx].startsWith('-')) {
        subcommand = args[idx].trim().toLowerCase();
        idx += 1;
      }
    }
  }

  const opts = {
    command,
    subcommand,
    help: command === 'help',
    mode: 'yaml',
    platform: 'web',
    cwd: '',
    files: '',
    configFile: '',
    project: '',
    runner: '',
    url: '',
    app: '',
    device: '',
    wdaHost: '',
    wdaPort: '',
    viewport: '',
    taskName: '',
    steps: '',
    assertText: '',
    saveYaml: '',
    treeFile: '',
    treeNodeId: '',
    treeStatus: '',
    treeError: '',
    treeNote: '',
    treeScreenshot: '',
    treeLogSnippet: '',
    treeDurationMs: undefined,
    treeCascade: false,
    parentOutputFile: '',
    aiProvider: 'agent',
    aiProfile: '',
    aiModel: '',
    aiCmd: '',
    headed: undefined,
    concurrent: '',
    continueOnError: false,
    keepWindow: false,
    shareBrowserContext: false,
    cache: undefined,
    cacheId: '',
    runDir: '',
    openReport: undefined,
    modelBaseUrl: '',
    modelApiKey: '',
    modelName: '',
    modelFamily: '',
    extraEnv: undefined,
    defaultRunner: undefined,
    defaultHeaded: undefined,
    defaultCache: undefined,
    defaultOpenReport: undefined,
    format: 'json',
    includeAuto: false,
    dryRun: false,
    positionals: [],
    providedFlags: new Set(),
  };

  const takeValue = (flag) => {
    if (idx + 1 >= args.length) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    idx += 1;
    return args[idx];
  };

  for (; idx < args.length; idx += 1) {
    const token = args[idx];
    if (token === '-h' || token === '--help') {
      opts.help = true;
      continue;
    }
    if (!token.startsWith('-')) {
      opts.positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;
    const val = () => (inlineVal !== undefined ? inlineVal : takeValue(flag));
    opts.providedFlags.add(flag);

    switch (flag) {
      case '--mode':
        opts.mode = val().trim().toLowerCase();
        break;
      case '--platform':
        opts.platform = val().trim().toLowerCase();
        break;
      case '--cwd':
      case '-C':
        opts.cwd = val();
        break;
      case '--files':
      case '--file':
        opts.files = val();
        break;
      case '--config':
        opts.configFile = val();
        break;
      case '--project':
        opts.project = val();
        break;
      case '--runner':
        opts.runner = val().trim().toLowerCase();
        break;
      case '--url':
        opts.url = val();
        break;
      case '--app':
        opts.app = val();
        break;
      case '--device':
        opts.device = val();
        break;
      case '--wda-host':
        opts.wdaHost = val();
        break;
      case '--wda-port':
        opts.wdaPort = val();
        break;
      case '--viewport':
        opts.viewport = val();
        break;
      case '--task-name':
        opts.taskName = val();
        break;
      case '--steps':
        opts.steps = val();
        break;
      case '--assert':
        opts.assertText = val();
        break;
      case '--save-yaml':
        opts.saveYaml = val();
        break;
      case '--tree-file':
        opts.treeFile = val();
        break;
      case '--node':
      case '--node-id':
        opts.treeNodeId = val();
        break;
      case '--status':
        opts.treeStatus = val();
        break;
      case '--error':
        opts.treeError = val();
        break;
      case '--note':
        opts.treeNote = val();
        break;
      case '--screenshot':
        opts.treeScreenshot = val();
        break;
      case '--log':
      case '--log-snippet':
        opts.treeLogSnippet = val();
        break;
      case '--duration-ms': {
        const parsed = Number.parseFloat(val());
        if (Number.isFinite(parsed) && parsed >= 0) opts.treeDurationMs = parsed;
        break;
      }
      case '--cascade':
        opts.treeCascade = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--parent-output-file':
        opts.parentOutputFile = val();
        break;
      case '--ai-provider':
        opts.aiProvider = val().trim().toLowerCase();
        break;
      case '--ai-profile':
        opts.aiProfile = val();
        break;
      case '--ai-model':
        opts.aiModel = val();
        break;
      case '--ai-cmd':
        opts.aiCmd = val();
        break;
      case '--headed':
        opts.headed = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--headless':
        opts.headed = false;
        break;
      case '--concurrent':
        opts.concurrent = val();
        break;
      case '--continue-on-error':
        opts.continueOnError = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--keep-window':
        opts.keepWindow = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--share-browser-context':
        opts.shareBrowserContext = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--cache':
        opts.cache = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--no-cache':
        opts.cache = false;
        break;
      case '--cache-id':
        opts.cacheId = val();
        break;
      case '--run-dir':
        opts.runDir = val();
        break;
      case '--open-report':
        opts.openReport = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      case '--no-open-report':
        opts.openReport = false;
        break;
      case '--model-base-url':
        opts.modelBaseUrl = val();
        break;
      case '--model-api-key':
        opts.modelApiKey = val();
        break;
      case '--model-name':
        opts.modelName = val();
        break;
      case '--model-family':
        opts.modelFamily = val();
        break;
      case '--extra-env':
        opts.extraEnv = val();
        break;
      case '--default-runner':
        opts.defaultRunner = val();
        break;
      case '--default-headed':
        opts.defaultHeaded = toBool(val(), false);
        break;
      case '--default-cache':
        opts.defaultCache = toBool(val(), true);
        break;
      case '--default-open-report':
        opts.defaultOpenReport = toBool(val(), false);
        break;
      case '--format':
        opts.format = val().trim().toLowerCase();
        break;
      case '--include-auto':
        opts.includeAuto = true;
        break;
      case '--dry-run':
        opts.dryRun = inlineVal !== undefined ? toBool(inlineVal, true) : true;
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }

  if (!opts.files && opts.positionals.length > 0 && opts.command === 'run') {
    opts.files = opts.positionals.join(',');
  }

  return opts;
}

export function detectRunnerKind({ requestedRunner, configFile, files, cwd, fsImpl = fs }) {
  const req = String(requestedRunner || 'auto').trim().toLowerCase();
  if (req === 'midscene' || req === 'midscene-test') {
    return req;
  }

  if (configFile && /\.(?:ts|mts|cts|js|mjs|cjs)$/i.test(configFile.trim())) {
    return 'midscene-test';
  }

  if (
    !files &&
    !configFile &&
    cwd &&
    ['midscene.config.ts', 'midscene.config.mts', 'midscene.config.js', 'midscene.config.mjs'].some(
      (name) => fsImpl.existsSync(path.join(cwd, name))
    )
  ) {
    return 'midscene-test';
  }

  if (files) {
    const first = splitCsv(files)[0];
    if (first && !hasGlob(first)) {
      const abs = path.isAbsolute(first) ? first : path.resolve(cwd || process.cwd(), first);
      if (fsImpl.existsSync(abs) && fsImpl.statSync(abs).isFile()) {
        try {
          const head = fsImpl.readFileSync(abs, 'utf-8').slice(0, 2048);
          if (/(?:^|\n)\s*cases\s*:/m.test(head) && !/(?:^|\n)\s*tasks\s*:/m.test(head)) {
            return 'midscene-test';
          }
        } catch {
          // Ignore file peek errors
        }
      }
    }
  }

  return 'midscene';
}

export function splitCsv(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function hasGlob(str) {
  return /[*?[\]{}]/.test(String(str || ''));
}

export async function isBinaryAvailable(bin, deps = {}) {
  if (typeof deps.isBinaryAvailable === 'function') {
    return deps.isBinaryAvailable(bin);
  }
  const execCmd = deps.execCmd;
  if (!execCmd) return false;
  const checker = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = await execCmd(checker, [bin], { allowNonZero: true, timeoutMs: 5000 });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

export async function resolveMidsceneInvocation({ runnerKind, cwd, deps = {} }) {
  const fsImpl = deps.fs || fs;
  const binName = runnerKind === 'midscene-test' ? 'midscene-test' : 'midscene';
  const localExt = process.platform === 'win32' ? '.cmd' : '';
  const localBin = path.join(cwd, 'node_modules', '.bin', `${binName}${localExt}`);

  if (fsImpl.existsSync(localBin)) {
    return {
      bin: localBin,
      prefixArgs: [],
      source: 'local',
      runnerKind,
    };
  }

  if (await isBinaryAvailable(binName, deps)) {
    return {
      bin: binName,
      prefixArgs: [],
      source: 'global',
      runnerKind,
    };
  }

  if (await isBinaryAvailable('npx', deps)) {
    const pkg = runnerKind === 'midscene-test' ? '@midscene/cli' : '@midscene/cli';
    const npxArgs =
      runnerKind === 'midscene-test'
        ? ['--yes', '--package', pkg, 'midscene-test']
        : ['--yes', pkg];
    return {
      bin: 'npx',
      prefixArgs: npxArgs,
      source: 'npx',
      runnerKind,
    };
  }

  return null;
}

export function snapshotHtmlReports(runDir, fsImpl = fs) {
  const map = new Map();
  const reportDir = path.join(runDir, 'report');
  if (!fsImpl.existsSync(reportDir)) {
    return map;
  }
  try {
    const entries = fsImpl.readdirSync(reportDir);
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.html')) continue;
      const fullPath = path.join(reportDir, entry);
      try {
        const stat = fsImpl.statSync(fullPath);
        if (stat.isFile()) {
          map.set(fullPath, stat.mtimeMs);
        }
      } catch {
        // Ignore stat error
      }
    }
  } catch {
    // Ignore readdir error
  }
  return map;
}

export function collectRunArtifacts(runDir, beforeSnapshot = new Map(), fsImpl = fs) {
  const afterSnapshot = snapshotHtmlReports(runDir, fsImpl);
  const changed = [];
  for (const [filePath, mtimeMs] of afterSnapshot.entries()) {
    const prev = beforeSnapshot.get(filePath);
    if (prev === undefined || mtimeMs > prev) {
      changed.push({ filePath, mtimeMs });
    }
  }
  changed.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let latestReportPath = changed[0]?.filePath || '';
  if (!latestReportPath && afterSnapshot.size > 0) {
    const all = Array.from(afterSnapshot.entries()).sort((a, b) => b[1] - a[1]);
    latestReportPath = all[0]?.[0] || '';
  }

  let testSummary = null;
  const summaryPath = path.join(runDir, 'test-results', 'summary.json');
  if (fsImpl.existsSync(summaryPath)) {
    try {
      testSummary = JSON.parse(fsImpl.readFileSync(summaryPath, 'utf-8'));
    } catch {
      testSummary = null;
    }
  }

  const resultMdPath = path.join(runDir, 'test-results', 'result.md');
  return {
    reportPath: latestReportPath,
    newReports: changed.map((c) => c.filePath),
    summaryPath: testSummary ? summaryPath : '',
    resultMdPath: fsImpl.existsSync(resultMdPath) ? resultMdPath : '',
    testSummary,
  };
}

export function buildMidsceneArgs({ runnerKind, targetFiles, configFile, project, opts }) {
  const args = [];
  const filesList = Array.isArray(targetFiles) ? targetFiles.filter(Boolean) : [];

  if (runnerKind === 'midscene-test') {
    args.push(...filesList);
    if (configFile) {
      args.push('--config', configFile);
    }
    if (project) {
      args.push('--project', project);
    }
    if (opts.headed) {
      args.push('--headed');
    }
    return args;
  }

  // Standard @midscene/cli (`midscene`)
  if (configFile) {
    args.push('--config', configFile);
  }
  if (filesList.length === 1 && !configFile && !hasGlob(filesList[0])) {
    args.push(filesList[0]);
  } else if (filesList.length > 0) {
    args.push('--files', ...filesList);
  }

  if (opts.headed) {
    args.push('--headed');
  }
  if (opts.keepWindow) {
    args.push('--keep-window');
  }
  if (opts.continueOnError) {
    args.push('--continue-on-error');
  }
  if (opts.shareBrowserContext) {
    args.push('--share-browser-context');
  }
  if (opts.concurrent && String(opts.concurrent).trim()) {
    const n = Number.parseInt(String(opts.concurrent).trim(), 10);
    if (Number.isFinite(n) && n > 0) {
      args.push('--concurrent', String(n));
    }
  }

  if (opts.mode === 'yaml') {
    if (opts.platform === 'android' && opts.device) {
      args.push('--android.deviceId', opts.device);
    }
    if (opts.platform === 'ios') {
      if (opts.wdaHost) args.push('--ios.wdaHost', opts.wdaHost);
      if (opts.wdaPort) args.push('--ios.wdaPort', String(opts.wdaPort));
    }
  }

  return args;
}

function readParentCasesFallback(parentOutputFile, fsImpl = fs) {
  const empty = { text: '', structuredTasks: null };
  if (!parentOutputFile || !fsImpl.existsSync(parentOutputFile)) {
    return empty;
  }
  try {
    const raw = fsImpl.readFileSync(parentOutputFile, 'utf-8').trim();
    if (!raw) return empty;
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.cases) && parsed.cases.length > 0) {
          const structuredTasks = [];
          const textParts = [];
          for (let i = 0; i < parsed.cases.length; i += 1) {
            const c = parsed.cases[i] || {};
            const title = String(c.title || c.name || `用例 ${i + 1}`).trim();
            const precondition = String(c.precondition || '').trim();
            const steps = String(c.steps || c.action || '').trim();
            const expected = String(c.expected || c.assert || '').trim();
            if (steps || expected) {
              structuredTasks.push({
                name: title,
                stepsText: steps,
                assertText: expected,
              });
              textParts.push(
                [
                  `### ${title}`,
                  precondition ? `前置条件:\n${precondition}` : '',
                  steps ? `步骤:\n${steps}` : '',
                  expected ? `预期结果:\n${expected}` : '',
                ]
                  .filter(Boolean)
                  .join('\n')
              );
            }
          }
          if (structuredTasks.length > 0) {
            return {
              text: textParts.join('\n\n'),
              structuredTasks,
            };
          }
        }
        if (typeof parsed?.reply === 'string' && parsed.reply.trim()) {
          return { text: parsed.reply.trim(), structuredTasks: null };
        }
        if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
          return { text: parsed.summary.trim(), structuredTasks: null };
        }
      } catch {
        // Fallback to raw text
      }
    }
    return { text: raw.slice(0, 8000), structuredTasks: null };
  } catch {
    return empty;
  }
}

export function buildAiYamlPrompt({ opts, sourceSteps }) {
  const platform = opts.platform || 'web';
  const targetLines = [];
  if (platform === 'web') {
    targetLines.push(`- 平台: web`);
    if (opts.url) targetLines.push(`- 目标 URL: ${opts.url}`);
    if (opts.viewport) targetLines.push(`- 视口尺寸: ${opts.viewport}`);
  } else if (platform === 'android') {
    targetLines.push(`- 平台: android`);
    if (opts.device) targetLines.push(`- deviceId: ${opts.device}`);
    if (opts.app) targetLines.push(`- launch 包名/入口: ${opts.app}`);
  } else if (platform === 'ios') {
    targetLines.push(`- 平台: ios`);
    if (opts.device) targetLines.push(`- udid: ${opts.device}`);
    if (opts.app) targetLines.push(`- launch Bundle ID: ${opts.app}`);
    if (opts.wdaHost) targetLines.push(`- wdaHost: ${opts.wdaHost}`);
    if (opts.wdaPort) targetLines.push(`- wdaPort: ${opts.wdaPort}`);
  }

  return `你是一名资深 UI 自动化测试工程师。请根据以下测试目标与需求，生成一份可直接被 Midscene.js CLI (\`@midscene/cli\`) 执行的标准 YAML 测试脚本。

## 目标环境
${targetLines.join('\n')}
${opts.taskName ? `- 任务名: ${opts.taskName}` : ''}

## 测试步骤与验收要求
${sourceSteps || '请基于目标环境生成基础冒烟检查。'}
${opts.assertText ? `\n## 附加视觉断言\n${opts.assertText}` : ''}

## 输出要求（严格遵守）
1. 仅输出一个完整、合法的 Midscene YAML 文件（可以包裹在 \`\`\`yaml 代码块中，不要输出多余解释）。
2. 顶层必须包含对应平台块（\`web:\` / \`android:\` / \`ios:\`）以及 \`tasks:\` 数组，每个 task 包含 \`name:\` 和 \`flow:\`。
3. \`flow:\` 中仅使用 Midscene 标准原语：\`ai\`、\`aiTap\`、\`aiInput\`、\`aiWaitFor\`、\`aiAssert\`、\`aiQuery\`、\`sleep\`。
4. 每条断言尽量从视觉可观测角度编写（界面文案、按钮状态、颜色/样式、列表内容等）。
`;
}

function parseAgentReply(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return '';
  try {
    const obj = JSON.parse(trimmed);
    if (typeof obj?.reply === 'string') return obj.reply;
  } catch {
    const start = trimmed.indexOf('{');
    if (start >= 0) {
      try {
        const obj = JSON.parse(trimmed.slice(start));
        if (typeof obj?.reply === 'string') return obj.reply;
      } catch {
        // Fallback to raw stdout
      }
    }
  }
  return trimmed;
}

async function generateYamlWithAi({ opts, cwd, sourceSteps, deps }) {
  const provider = opts.aiProvider || 'agent';
  const prompt = buildAiYamlPrompt({ opts, sourceSteps });

  if (provider === 'custom') {
    if (!opts.aiCmd || !opts.aiCmd.trim()) {
      throw new Error('选择 --ai-provider custom 时必须提供 --ai-cmd');
    }
    const res = await deps.execShell(opts.aiCmd, {
      cwd,
      env: {
        ...process.env,
        MIDSCENE_AI_PROMPT: prompt,
        MIDSCENE_TARGET_PLATFORM: opts.platform,
        MIDSCENE_TARGET_URL: opts.url || '',
        MIDSCENE_TARGET_APP: opts.app || '',
      },
      input: prompt,
      forwardStderr: true,
      allowNonZero: true,
    });
    if (res.exitCode !== 0) {
      throw new Error(`自定义 AI 命令退出码 ${res.exitCode}: ${(res.stderr || res.stdout).trim()}`);
    }
    return extractYamlFromAiOutput(res.stdout);
  }

  const hasAgentCli = await isBinaryAvailable('agent-cli', deps);
  if (!hasAgentCli) {
    throw new Error(
      'ai-gen 模式需要统一 Agent CLI "agent-cli"（或改用 --ai-provider custom / --mode quick）。请先安装：npm install -g ./plugins/tools/agent-cli'
    );
  }

  const args = ['run', '--caller', 'midscene', '--cwd', cwd, '--prompt', '-'];
  if (provider !== 'agent') {
    args.push('--backend', provider);
  }
  if (opts.aiProfile) {
    args.push('--profile', opts.aiProfile);
  }
  if (opts.aiModel) {
    args.push('--model', opts.aiModel);
  }

  const res = await deps.execCmd('agent-cli', args, {
    cwd,
    input: prompt,
    forwardStderr: true,
    allowNonZero: true,
  });
  if (res.exitCode !== 0) {
    throw new Error(`agent-cli 生成 YAML 失败（退出码 ${res.exitCode}）: ${(res.stderr || res.stdout).trim()}`);
  }
  const reply = parseAgentReply(res.stdout);
  return extractYamlFromAiOutput(reply);
}

async function openFileInBrowser(filePath, deps = {}) {
  if (!filePath || !deps.execCmd) return false;
  try {
    if (process.platform === 'darwin') {
      await deps.execCmd('open', [filePath], { allowNonZero: true, timeoutMs: 5000 });
      return true;
    }
    if (process.platform === 'win32') {
      await deps.execCmd('cmd.exe', ['/c', 'start', '', filePath], {
        allowNonZero: true,
        timeoutMs: 5000,
      });
      return true;
    }
    await deps.execCmd('xdg-open', [filePath], { allowNonZero: true, timeoutMs: 5000 });
    return true;
  } catch {
    return false;
  }
}

const EXPLICIT_STEP_DIRECTIVE_RE =
  /^(?:aiAssert|assert|断言|aiWaitFor|waitFor|wait|等待|aiTap|tap|click|点击|aiQuery|query|提取|sleep|休眠|aiAct|ai|执行|操作)\s*[:：]/i;

function buildOrderedUnitFlow(unitSteps) {
  const stepLines = [];
  const orderedSteps = [];
  for (const s of unitSteps) {
    const text = s.description ? `${s.title}（${s.description}）` : s.title;
    if (s.kind === 'assert') {
      const stripped = text.replace(/^(?:aiAssert|assert|断言)\s*[:：]\s*/i, '');
      stepLines.push(`assert: ${stripped}`);
    } else if (EXPLICIT_STEP_DIRECTIVE_RE.test(text)) {
      stepLines.push(text);
    } else {
      stepLines.push(`ai: ${text}`);
    }
    orderedSteps.push(s);
  }
  return {
    stepsText: stepLines.join('\n'),
    orderedSteps,
  };
}

export async function runCommand(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const envInput = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const log = typeof deps.log === 'function' ? deps.log : () => {};

  if (opts.command === 'tree') {
    const sub = opts.subcommand || 'summary';
    const targetFile = opts.treeFile || opts.files;
    if (!targetFile) {
      throw new Error('tree 命令必须提供 --tree-file 或 --file');
    }
    const resolvedFile = path.resolve(expandHome(targetFile, homeDir));
    if (sub === 'reset') {
      const updated = resetTreeStatuses(resolvedFile, fsImpl);
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          ok: true,
          treeViewFile: resolvedFile,
          stats: summarizeTree(updated),
        },
      };
    }
    if (sub === 'mark') {
      const updated = markTreeNode(
        resolvedFile,
        {
          nodeId: opts.treeNodeId,
          status: opts.treeStatus,
          durationMs: opts.treeDurationMs,
          error: opts.treeError || undefined,
          note: opts.treeNote || undefined,
          screenshotPath: opts.treeScreenshot || undefined,
          logSnippet: opts.treeLogSnippet || undefined,
          cascade: opts.treeCascade,
        },
        fsImpl
      );
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          ok: true,
          treeViewFile: resolvedFile,
          nodeId: opts.treeNodeId,
          status: opts.treeStatus,
          stats: summarizeTree(updated),
        },
      };
    }
    const doc = readTreeFile(resolvedFile, fsImpl);
    if (!doc) {
      throw new Error(`找不到有效的树文件: ${resolvedFile}`);
    }
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        ok: true,
        treeViewFile: resolvedFile,
        title: doc.title,
        stats: summarizeTree(doc),
        selectedUnits: extractSelectedExecutionUnits(doc),
      },
    };
  }

  if (opts.command === 'devices') {
    const devices = await listAndroidDevices(deps);
    if (opts.format === 'options') {
      return {
        exitCode: EXIT_CODES.OK,
        result: formatDeviceOptions(devices, { includeAuto: opts.includeAuto }),
      };
    }
    return {
      exitCode: EXIT_CODES.OK,
      result: { devices },
    };
  }

  if (opts.command === 'config') {
    const sub = opts.subcommand || 'show';
    if (sub === 'read-form') {
      const { config } = readConfig({ env: envInput, homeDir });
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          modelBaseUrl: config.modelBaseUrl,
          modelApiKey: config.modelApiKey,
          modelName: config.modelName,
          modelFamily: config.modelFamily,
          defaultRunner: config.defaultRunner,
          defaultHeaded: config.defaultHeaded,
          defaultCache: config.defaultCache,
          defaultOpenReport: config.defaultOpenReport,
          extraEnv: config.extraEnv,
        },
      };
    }
    if (sub === 'write-form') {
      const { config: current } = readConfig({ env: envInput, homeDir });
      const flags = opts.providedFlags || new Set();
      const next = {
        ...current,
        modelBaseUrl: flags.has('--model-base-url') ? opts.modelBaseUrl : current.modelBaseUrl,
        modelApiKey: flags.has('--model-api-key') ? opts.modelApiKey : current.modelApiKey,
        modelName: flags.has('--model-name') ? opts.modelName : current.modelName,
        modelFamily: flags.has('--model-family') ? opts.modelFamily : current.modelFamily,
        defaultRunner: flags.has('--default-runner') ? opts.defaultRunner : current.defaultRunner,
        defaultHeaded: flags.has('--default-headed') ? opts.defaultHeaded : current.defaultHeaded,
        defaultCache: flags.has('--default-cache') ? opts.defaultCache : current.defaultCache,
        defaultOpenReport: flags.has('--default-open-report')
          ? opts.defaultOpenReport
          : current.defaultOpenReport,
        extraEnv: flags.has('--extra-env') ? opts.extraEnv : current.extraEnv,
      };
      const saved = writeConfig(next, { env: envInput, homeDir });
      log(`[midscene-cli] 已保存全局配置: ${saved.path}`);
      return {
        exitCode: EXIT_CODES.OK,
        result: {
          ok: true,
          configPath: saved.path,
          modelBaseUrl: saved.config.modelBaseUrl,
          modelName: saved.config.modelName,
          modelFamily: saved.config.modelFamily,
          defaultRunner: saved.config.defaultRunner,
          defaultHeaded: saved.config.defaultHeaded,
          defaultCache: saved.config.defaultCache,
          defaultOpenReport: saved.config.defaultOpenReport,
        },
      };
    }
    // show (redacted)
    const { path: cfgPath, exists, config } = readConfig({ env: envInput, homeDir });
    const runtime = resolveRuntimeEnv({ config, processEnv: envInput });
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        configPath: cfgPath,
        exists,
        config: {
          ...config,
          modelApiKey: config.modelApiKey ? runtime.summary.MIDSCENE_MODEL_API_KEY : '',
        },
        effectiveEnv: runtime.summary,
      },
    };
  }

  // `run` command
  if (!VALID_MODES.has(opts.mode)) {
    throw new Error(`不支持的执行模式: ${opts.mode}（可选: yaml, quick, ai-gen）`);
  }
  if (!VALID_PLATFORMS.has(opts.platform)) {
    throw new Error(`不支持的目标平台: ${opts.platform}（可选: web, android, ios）`);
  }

  const cwd = path.resolve(expandHome(opts.cwd || process.cwd(), homeDir));
  if (!fsImpl.existsSync(cwd)) {
    throw new Error(`工作目录不存在: ${cwd}`);
  }

  const { config } = readConfig({ env: envInput, homeDir });
  const headed = opts.headed !== undefined ? opts.headed : config.defaultHeaded;
  const cacheEnabled = opts.cache !== undefined ? opts.cache : config.defaultCache;
  const openReport = opts.openReport !== undefined ? opts.openReport : config.defaultOpenReport;
  const effectiveOpts = {
    ...opts,
    headed,
    cache: cacheEnabled,
    openReport,
  };

  const runDir = opts.runDir
    ? path.resolve(cwd, expandHome(opts.runDir, homeDir))
    : path.join(cwd, 'midscene_run');

  const runtime = resolveRuntimeEnv({
    config,
    cwd,
    processEnv: envInput,
    overrides: {
      modelBaseUrl: opts.modelBaseUrl,
      modelApiKey: opts.modelApiKey,
      modelName: opts.modelName,
      modelFamily: opts.modelFamily,
    },
    runDir,
    cacheEnabled,
  });

  let targetFiles = [];
  let configFile = opts.configFile
    ? path.resolve(cwd, expandHome(opts.configFile, homeDir))
    : '';
  let generatedYamlPath = '';
  let generatedYamlContent = '';
  const sourceTreeFile = opts.treeFile
    ? path.resolve(cwd, expandHome(opts.treeFile, homeDir))
    : '';
  const preparedTree =
    !opts.dryRun && sourceTreeFile
      ? prepareIsolatedRunTree(sourceTreeFile, {
          toolTag: 'midscene',
          nodeId: envInput.TMIND_NODE_ID || '',
          contextFile: envInput.TMIND_CONTEXT_FILE || '',
          fsImpl,
        })
      : { treeFile: sourceTreeFile, isolated: false };
  const resolvedTreeFile = preparedTree.treeFile;
  if (preparedTree.isolated) {
    log(`[midscene-cli] 已创建节点独立执行导图副本: ${resolvedTreeFile}`);
  }
  let treeUnits = null;

  if (opts.mode === 'quick' && !opts.steps && resolvedTreeFile && fsImpl.existsSync(resolvedTreeFile)) {
    const treeDoc = readTreeFile(resolvedTreeFile, fsImpl);
    if (treeDoc) {
      const selected = extractSelectedExecutionUnits(treeDoc);
      if (selected.length === 0) {
        throw new Error(
          `用例树 ${resolvedTreeFile} 中没有已勾选的用例分支，请在 tmind 导图视图中勾选至少一条分支后再执行`
        );
      }
      treeUnits = selected;
      const structuredTasks = selected.map((u) => {
        const { stepsText } = buildOrderedUnitFlow(u.steps);
        return {
          name: u.fullTitle || u.title,
          stepsText,
          assertText: '',
        };
      });
      generatedYamlContent = buildQuickYaml({
        platform: opts.platform,
        url: opts.url,
        app: opts.app,
        device: opts.device,
        wdaHost: opts.wdaHost,
        wdaPort: opts.wdaPort,
        viewport: opts.viewport,
        taskName: opts.taskName || treeDoc.title,
        stepsText: '',
        assertText: opts.assertText,
        structuredTasks,
        cache: cacheEnabled,
        cacheId: opts.cacheId,
      });
      const defaultYamlName = `${slugifyName(opts.taskName || treeDoc.title || opts.platform)}-${Date.now()}.yaml`;
      generatedYamlPath = opts.saveYaml
        ? path.resolve(cwd, expandHome(opts.saveYaml, homeDir))
        : path.join(runDir, 'generated', defaultYamlName);
      if (!opts.dryRun || opts.saveYaml) {
        fsImpl.mkdirSync(path.dirname(generatedYamlPath), { recursive: true });
        fsImpl.writeFileSync(generatedYamlPath, generatedYamlContent, 'utf-8');
        log(
          `[midscene-cli] 已按用例树选中分支生成 YAML（共 ${selected.length} 个场景）: ${generatedYamlPath}`
        );
      } else {
        log(
          `[midscene-cli] Dry-run 用例树选中场景（共 ${selected.length} 个）YAML 预览:\n${generatedYamlContent.trimEnd()}`
        );
      }
      targetFiles = [generatedYamlPath];
    }
  }

  if (!treeUnits && opts.mode === 'yaml') {
    targetFiles = splitCsv(opts.files);
    if (targetFiles.length === 0 && !configFile) {
      // Check if midscene.config.ts exists in cwd
      const autoCfg = [
        'midscene.config.ts',
        'midscene.config.mts',
        'midscene.config.js',
        'midscene.config.mjs',
      ].find((name) => fsImpl.existsSync(path.join(cwd, name)));
      if (autoCfg) {
        configFile = path.join(cwd, autoCfg);
      } else {
        throw new Error(
          'YAML 模式请填写 --files（YAML 文件路径或 glob）或 --config（配置文件）；也可切换为「自然语言快速测试」模式'
        );
      }
    }
  } else if (!treeUnits) {
    const parentFallback = !opts.steps
      ? readParentCasesFallback(opts.parentOutputFile, fsImpl)
      : { text: '', structuredTasks: null };
    const sourceSteps = opts.steps || parentFallback.text;

    if (opts.mode === 'quick') {
      generatedYamlContent = buildQuickYaml({
        platform: opts.platform,
        url: opts.url,
        app: opts.app,
        device: opts.device,
        wdaHost: opts.wdaHost,
        wdaPort: opts.wdaPort,
        viewport: opts.viewport,
        taskName: opts.taskName,
        stepsText: opts.steps ? opts.steps : parentFallback.structuredTasks ? '' : sourceSteps,
        assertText: opts.assertText,
        structuredTasks: opts.steps ? null : parentFallback.structuredTasks,
        cache: cacheEnabled,
        cacheId: opts.cacheId,
      });
    } else if (opts.mode === 'ai-gen') {
      if (!sourceSteps && !opts.assertText) {
        throw new Error('AI 生成模式至少需要提供自然语言步骤、断言或上游节点输出');
      }
      log(`[midscene-cli] 正在通过 AI (${opts.aiProvider}) 生成 Midscene YAML...`);
      generatedYamlContent = await generateYamlWithAi({
        opts: effectiveOpts,
        cwd,
        sourceSteps,
        deps,
      });
    }

    const defaultYamlName = `${slugifyName(opts.taskName || opts.url || opts.app || opts.platform)}-${Date.now()}.yaml`;
    generatedYamlPath = opts.saveYaml
      ? path.resolve(cwd, expandHome(opts.saveYaml, homeDir))
      : path.join(runDir, 'generated', defaultYamlName);

    if (!opts.dryRun || opts.saveYaml) {
      fsImpl.mkdirSync(path.dirname(generatedYamlPath), { recursive: true });
      fsImpl.writeFileSync(generatedYamlPath, generatedYamlContent, 'utf-8');
      log(`[midscene-cli] 已生成 YAML 用例: ${generatedYamlPath}`);
    } else {
      log(`[midscene-cli] Dry-run 生成 YAML 预览（未写入磁盘）:\n${generatedYamlContent.trimEnd()}`);
    }
    targetFiles = [generatedYamlPath];
  }

  const requestedRunner = opts.runner || config.defaultRunner || 'auto';
  if (!VALID_RUNNERS.has(requestedRunner)) {
    throw new Error(`不支持的 runner: ${requestedRunner}（可选: auto, midscene, midscene-test）`);
  }

  const runnerKind =
    opts.mode === 'yaml'
      ? detectRunnerKind({
          requestedRunner,
          configFile,
          files: opts.files,
          cwd,
          fsImpl,
        })
      : 'midscene';

  const invocation = await resolveMidsceneInvocation({ runnerKind, cwd, deps });
  const cliArgs = buildMidsceneArgs({
    runnerKind,
    targetFiles,
    configFile,
    project: opts.project,
    opts: effectiveOpts,
  });

  const fullArgs = invocation ? [...invocation.prefixArgs, ...cliArgs] : cliArgs;
  const commandPreview = invocation ? [invocation.bin, ...fullArgs].join(' ') : '';

  if (opts.dryRun) {
    log(`[midscene-cli] Dry-run 预演模式（不实际启动浏览器或设备）`);
    if (commandPreview) {
      log(`[midscene-cli] 待执行命令: ${commandPreview}`);
    }
    log(`[midscene-cli] 模型配置: ${JSON.stringify(runtime.summary)}`);
    return {
      exitCode: EXIT_CODES.OK,
      result: {
        status: 'dry-run',
        summary: treeUnits
          ? `Dry-run (${opts.platform} · ${treeUnits.length} 场景)`
          : `Dry-run (${opts.platform}/${opts.mode})`,
        cwd,
        mode: opts.mode,
        platform: opts.platform,
        device: opts.device || '',
        runner: runnerKind,
        runnerSource: invocation?.source || 'missing',
        command: commandPreview,
        runDir,
        yamlPath: generatedYamlPath || targetFiles[0] || '',
        ...(resolvedTreeFile ? { treeViewFile: resolvedTreeFile } : {}),
        ...(treeUnits ? { selectedUnitCount: treeUnits.length } : {}),
        generatedYaml: generatedYamlContent || undefined,
        hasModelKey: runtime.hasModelKey,
        envSummary: runtime.summary,
      },
    };
  }

  if (!invocation) {
    throw new Error(
      '未检测到 Midscene CLI（midscene / npx）。请先安装：npm install -g @midscene/cli（或在项目内安装 @midscene/cli）'
    );
  }

  if (!runtime.hasModelKey) {
    const err = new Error(
      '未检测到 Midscene 视觉模型 API Key（MIDSCENE_MODEL_API_KEY / OPENAI_API_KEY）。请在 tmind「工具管理 → Midscene 自动化测试 → 配置」中填写视觉模型信息，或在项目 .env 中配置后重试。'
    );
    err.exitCode = EXIT_CODES.CONFIG_MISSING;
    throw err;
  }

  fsImpl.mkdirSync(runDir, { recursive: true });
  const beforeReports = snapshotHtmlReports(runDir, fsImpl);

  log(`[midscene-cli] 工作目录: ${cwd}`);
  log(`[midscene-cli] 执行器: ${invocation.bin} (${invocation.source}, ${runnerKind})`);
  log(
    `[midscene-cli] 视觉模型: ${runtime.summary.MIDSCENE_MODEL_NAME || '(默认)'}${runtime.summary.MIDSCENE_MODEL_FAMILY ? ` [${runtime.summary.MIDSCENE_MODEL_FAMILY}]` : ''} | 产物目录: ${runDir}`
  );

  // Live tree-driven execution: run each selected scenario sequentially and update treeViewFile in real time
  if (treeUnits && resolvedTreeFile) {
    resetTreeStatuses(resolvedTreeFile, fsImpl);
    const batchStart = Date.now();
    const unitReports = [];
    let passedUnits = 0;
    let failedUnits = 0;

    for (let i = 0; i < treeUnits.length; i += 1) {
      const unit = treeUnits[i];
      log(`[midscene-cli] [${i + 1}/${treeUnits.length}] 开始执行场景: ${unit.fullTitle}`);
      // Mark only the scenario + first step as running (avoid flooding all children)
      markTreeNode(
        resolvedTreeFile,
        { nodeId: unit.id, status: 'running', cascade: false },
        fsImpl
      );
      if (unit.steps[0]) {
        markTreeNode(
          resolvedTreeFile,
          { nodeId: unit.steps[0].id, status: 'running', cascade: false },
          fsImpl
        );
      }

      const { stepsText, orderedSteps } = buildOrderedUnitFlow(unit.steps);

      const unitYaml = buildQuickYaml({
        platform: opts.platform,
        url: opts.url,
        app: opts.app,
        device: opts.device,
        wdaHost: opts.wdaHost,
        wdaPort: opts.wdaPort,
        viewport: opts.viewport,
        taskName: unit.fullTitle || unit.title,
        stepsText,
        assertText: opts.assertText || '',
        cache: cacheEnabled,
        cacheId: opts.cacheId ? `${opts.cacheId}-${unit.id}` : '',
      });
      const unitYamlPath = path.join(
        runDir,
        'generated',
        `${slugifyName(unit.id || `unit-${i + 1}`)}-${Date.now()}.yaml`
      );
      fsImpl.mkdirSync(path.dirname(unitYamlPath), { recursive: true });
      fsImpl.writeFileSync(unitYamlPath, unitYaml, 'utf-8');

      const unitCliArgs = buildMidsceneArgs({
        runnerKind: 'midscene',
        targetFiles: [unitYamlPath],
        configFile: '',
        project: '',
        opts: effectiveOpts,
      });
      const unitFullArgs = [...invocation.prefixArgs, ...unitCliArgs];
      const unitBefore = snapshotHtmlReports(runDir, fsImpl);
      const unitStart = Date.now();

      const unitRes = await deps.execCmd(invocation.bin, unitFullArgs, {
        cwd,
        env: runtime.env,
        forwardStdout: true,
        forwardStderr: true,
        allowNonZero: true,
      });
      const unitDurationMs = Date.now() - unitStart;
      const unitArtifacts = collectRunArtifacts(runDir, unitBefore, fsImpl);
      if (unitArtifacts.reportPath) {
        unitReports.push(unitArtifacts.reportPath);
      }

      const parsedReport = unitArtifacts.reportPath
        ? parseMidsceneHtmlReport(unitArtifacts.reportPath, {
            screenshotsDir: path.join(runDir, 'screenshots'),
            unitId: slugifyName(unit.id || `unit-${i + 1}`),
            fsImpl,
          })
        : null;

      const rawOutputSnippet = String(unitRes.stderr || unitRes.stdout || '').trim().slice(-2000);
      const fallbackError = extractHumanError(
        unitRes.stdout,
        unitRes.stderr,
        `Midscene 退出码 ${unitRes.exitCode}`
      );

      if (parsedReport && parsedReport.steps.length > 0) {
        // Apply precise per-step status, timing, AI thought/error, and screenshot
        let firstFailureMsg = '';
        let firstFailureShot = '';
        let hitFailure = false;

        for (let sIdx = 0; sIdx < orderedSteps.length; sIdx += 1) {
          const stepNode = orderedSteps[sIdx];
          const execStep = parsedReport.steps[sIdx];
          if (!execStep || hitFailure) {
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: stepNode.id,
                status: 'pending',
                reportPath: unitArtifacts.reportPath || undefined,
              },
              fsImpl
            );
            continue;
          }

          if (execStep.status === 'failed') {
            hitFailure = true;
            firstFailureMsg = execStep.error || fallbackError;
            firstFailureShot = execStep.screenshotPath || '';
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: stepNode.id,
                status: 'failed',
                durationMs: execStep.durationMs,
                error: firstFailureMsg,
                screenshotPath: execStep.screenshotPath || undefined,
                reportPath: unitArtifacts.reportPath || undefined,
                logSnippet: rawOutputSnippet || undefined,
              },
              fsImpl
            );
          } else {
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: stepNode.id,
                status: 'passed',
                durationMs: execStep.durationMs,
                note: execStep.note || undefined,
                screenshotPath: execStep.screenshotPath || undefined,
                reportPath: unitArtifacts.reportPath || undefined,
              },
              fsImpl
            );
          }
        }

        const unitFailed = unitRes.exitCode !== 0 || hitFailure;
        if (unitFailed) {
          failedUnits += 1;
          // If process exited non-zero after all parsed steps seemed finished, mark the last executed step
          if (!hitFailure && orderedSteps.length > 0) {
            const failIdx = Math.min(parsedReport.steps.length, orderedSteps.length) - 1;
            const targetStep = orderedSteps[Math.max(0, failIdx)];
            firstFailureMsg = fallbackError;
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: targetStep.id,
                status: 'failed',
                error: fallbackError,
                reportPath: unitArtifacts.reportPath || undefined,
                logSnippet: rawOutputSnippet || undefined,
              },
              fsImpl
            );
          }
          markTreeNode(
            resolvedTreeFile,
            {
              nodeId: unit.id,
              status: 'failed',
              durationMs: unitDurationMs,
              error: firstFailureMsg || fallbackError,
              screenshotPath: firstFailureShot || undefined,
              reportPath: unitArtifacts.reportPath || undefined,
            },
            fsImpl
          );
        } else {
          passedUnits += 1;
          markTreeNode(
            resolvedTreeFile,
            {
              nodeId: unit.id,
              status: 'passed',
              durationMs: unitDurationMs,
              reportPath: unitArtifacts.reportPath || undefined,
            },
            fsImpl
          );
        }
      } else if (unitRes.exitCode === 0) {
        passedUnits += 1;
        markTreeNode(
          resolvedTreeFile,
          {
            nodeId: unit.id,
            status: 'passed',
            durationMs: unitDurationMs,
            reportPath: unitArtifacts.reportPath || undefined,
            cascade: true,
          },
          fsImpl
        );
      } else {
        failedUnits += 1;
        // Without a step-level report, fail only the first step and keep remaining steps pending
        for (let sIdx = 0; sIdx < orderedSteps.length; sIdx += 1) {
          const stepNode = orderedSteps[sIdx];
          if (sIdx === 0) {
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: stepNode.id,
                status: 'failed',
                durationMs: unitDurationMs,
                error: fallbackError,
                reportPath: unitArtifacts.reportPath || undefined,
                logSnippet: rawOutputSnippet || undefined,
              },
              fsImpl
            );
          } else {
            markTreeNode(
              resolvedTreeFile,
              {
                nodeId: stepNode.id,
                status: 'pending',
                reportPath: unitArtifacts.reportPath || undefined,
              },
              fsImpl
            );
          }
        }
        markTreeNode(
          resolvedTreeFile,
          {
            nodeId: unit.id,
            status: 'failed',
            durationMs: unitDurationMs,
            error: fallbackError,
            reportPath: unitArtifacts.reportPath || undefined,
          },
          fsImpl
        );
      }
    }

    const totalDurationMs = Date.now() - batchStart;
    const allArtifacts = collectRunArtifacts(runDir, beforeReports, fsImpl);
    const finalReportPath = unitReports[unitReports.length - 1] || allArtifacts.reportPath;
    if (finalReportPath && openReport) {
      await openFileInBrowser(finalReportPath, deps);
    }

    const finalDoc = readTreeFile(resolvedTreeFile, fsImpl);
    const treeStats = summarizeTree(finalDoc);
    const allPassed = failedUnits === 0;
    const summary = `${allPassed ? '通过' : '失败'} ${passedUnits}/${treeUnits.length} 场景 · ${opts.platform}`;

    return {
      exitCode: allPassed ? EXIT_CODES.OK : EXIT_CODES.RUN_FAILED,
      result: {
        status: allPassed ? 'passed' : 'failed',
        summary,
        cwd,
        mode: opts.mode,
        platform: opts.platform,
        device: opts.device || '',
        runner: runnerKind,
        runnerSource: invocation.source,
        durationMs: totalDurationMs,
        runDir,
        yamlPath: generatedYamlPath,
        treeViewFile: resolvedTreeFile,
        treeStats,
        passedUnits,
        failedUnits,
        totalUnits: treeUnits.length,
        reportPath: finalReportPath,
        newReports: unitReports.length > 0 ? unitReports : allArtifacts.newReports,
        exitCode: allPassed ? 0 : 1,
      },
    };
  }

  log(`[midscene-cli] 命令: ${commandPreview}`);
  const startedAt = Date.now();
  const execRes = await deps.execCmd(invocation.bin, fullArgs, {
    cwd,
    env: runtime.env,
    forwardStdout: true,
    forwardStderr: true,
    allowNonZero: true,
  });
  const durationMs = Date.now() - startedAt;

  const artifacts = collectRunArtifacts(runDir, beforeReports, fsImpl);
  const passed = execRes.exitCode === 0;

  if (artifacts.reportPath) {
    log(`[midscene-cli] HTML 可视化报告: ${artifacts.reportPath}`);
    if (openReport) {
      await openFileInBrowser(artifacts.reportPath, deps);
    }
  }

  const labelTarget =
    opts.taskName || opts.url || opts.app || (targetFiles[0] ? path.basename(targetFiles[0]) : opts.platform);
  const summary = `${passed ? '通过' : '失败'} · ${opts.platform} · ${labelTarget}`;

  return {
    exitCode: passed ? EXIT_CODES.OK : execRes.exitCode || EXIT_CODES.RUN_FAILED,
    result: {
      status: passed ? 'passed' : 'failed',
      summary,
      cwd,
      mode: opts.mode,
      platform: opts.platform,
      device: opts.device || '',
      runner: runnerKind,
      runnerSource: invocation.source,
      command: commandPreview,
      durationMs,
      runDir,
      yamlPath: generatedYamlPath || targetFiles[0] || '',
      ...(resolvedTreeFile ? { treeViewFile: resolvedTreeFile } : {}),
      reportPath: artifacts.reportPath,
      newReports: artifacts.newReports,
      summaryPath: artifacts.summaryPath,
      resultMdPath: artifacts.resultMdPath,
      testSummary: artifacts.testSummary,
      exitCode: execRes.exitCode,
    },
  };
}
