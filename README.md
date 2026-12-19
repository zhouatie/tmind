<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-wordmark-dark.svg" />
    <img src="./assets/logo-wordmark.svg" alt="tmind" height="44" />
  </picture>
</p>

思维导图式本地 CLI 工作流编排工具。

用一棵树组织本地命令行任务，右键新建节点即刻执行；整套结构可保存为工作流或模板，再用 `tmind run` 在终端无头复跑。

- **零耦合**：右键菜单里的每个选项都来自独立安装的 CLI 工具插件（Tool Manifest JSON），核心代码不含任何具体工具的分支逻辑。
- **即时执行**：节点创建后立即运行，同一父节点下的子节点天然并行。
- **可复跑**：画布可另存为工作流或模板，也可在终端按树形拓扑重新执行。

---

## 快速开始

要求 Node.js >= 20，包管理器使用 pnpm。

```bash
git clone git@github.com:zhouatie/tmind.git
cd tmind
pnpm install
pnpm build          # 构建 core / server / web / cli

# 安装内置插件
node packages/cli/dist/index.js tool install ./plugins

# 启动工作台（默认 http://127.0.0.1:5456 并自动打开浏览器）
node packages/cli/dist/index.js
```

需要全局命令 `tmind` 时，在 `packages/cli` 下执行 `pnpm link --global`。

---

## 命令

| 命令 | 说明 |
| :--- | :--- |
| `tmind` | 启动本地服务并打开 Web 工作台。支持 `--port <port>`（默认 5456）、`--host <host>`（默认 127.0.0.1）、`--no-open` |
| `tmind run <workflow>` | 终端无头执行工作流。支持 `--from <nodeId>` 指定起始节点、`--set <nodeId>.<param>=<value>` 覆盖参数（可重复）、`--keep-alive` 保持 daemon 进程存活直到 Ctrl+C |
| `tmind workflows` | 列出已保存的工作流 |
| `tmind workflow remove <workflow>` | 删除已保存的工作流（支持按 ID 或名称，别名 `rm`） |
| `tmind templates` | 列出已保存的模板 |
| `tmind tool install <path>` | 安装工具清单（单个 JSON 文件或包含多个 JSON 的目录） |
| `tmind tool list [--check]` | 列出已安装工具；`--check` 同时检测底层 CLI 是否可用 |
| `tmind tool remove <id>` | 卸载工具 |
| `tmind tool install-cli <id>` | 执行工具声明的 `installCommand`，安装底层 CLI |
| `tmind ctl start <workflow>` | 通过运行中的 `tmind` 服务启动一轮工作流（Web 端实时可见），支持注入 `--cwd`、附着当前会话为外部监工（`--supervisor-mode external --goal <目标>`），服务未启动时默认后台静默拉起 `tmind --no-open` |
| `tmind ctl plan <workflow>` | 预检工作流匹配、`cwd` 绑定与缺失的必填输入 |
| `tmind ctl supervisor wait / report` | 外部监工事件驱动阻塞等待（含日志打包与噪音过滤）及向 Web 端实时上报诊断/动作/结论 |
| `tmind ctl tool list / plan / run` | 通过运行中的 `tmind` 服务发现、预检并按需执行或串联多个 CLI 插件（支持 `--from-run` / `--context` 继承上游插件上下文，Web 端「独立工具」实时可见），并支持 `wait`、`status`、`logs`、`follow-up`、`stop`、`cleanup` |
| `tmind skill install [--dir <path>]` | 安装通用 Agent Skills（`tmind-pipeline`、`tmind-tool`）到指定目录（默认 `~/.agents/skills`，适用于 T3 Code、pi cli、Claude Code、Codex 等） |

---

## 使用流程

1. 终端执行 `tmind`，浏览器打开画布，画布默认有一个根节点。
2. 在根节点右键，菜单按分类列出已安装工具；选择后弹出参数表单（若有参数），确认即创建节点并执行。
3. 节点执行后，在子节点右键可看到适用于当前上下文的工具（例如已提供 `cwd` 后才出现「Node 服务」）。
4. 点击任意节点，右侧抽屉展示实时输出，可重跑、编辑参数、停止。
5. 画布可另存为工作流，或存为模板（可选是否保留节点参数）复用到新工作流。

执行模型：

- **父子串行**：父节点 `oneshot` 成功退出，或 `daemon` 满足就绪条件后，才触发子节点。
- **同级并行**：同一父节点下的所有子节点并发启动。
- **上下文继承**：`cwd`、环境变量沿树向下传递；父节点 stdout 通过 `{{parent.output}}` / `{{parent.outputFile}}` 传给直接子节点。

---

## 工具插件（Tool Manifest）

工具是一个声明式 JSON，安装后存放在 `~/.tmind/tools/<id>.json`；项目级 `.tmind/tools/*.json` 可补充或覆盖。新增、删除文件后右键菜单实时生效。

```json
{
  "id": "project-dir",
  "name": "项目目录",
  "category": "工作区",
  "icon": "folder",
  "mode": "oneshot",
  "applicableParents": ["root", "*"],
  "provides": { "cwd": "{{params.path}}" },
  "titleTemplate": "{{params.path}}",
  "params": [
    { "key": "path", "label": "路径", "type": "directory", "required": true }
  ],
  "command": "test -d {{shell:params.path}} && cd {{shell:params.path}} && pwd"
}
```

核心字段：

| 字段 | 说明 |
| :--- | :--- |
| `mode` | `oneshot` 一次性任务，或 `daemon` 常驻进程 |
| `applicableParents` | 菜单可见范围：`["root"]` 仅根节点、`["*"]` 全部节点、`["capability:cwd"]` 上下文已提供 cwd 的节点、`["tool:<id>"]` 指定工具的子节点 |
| `provides` | 向子节点提供的上下文键值，如 `{ "cwd": "{{params.path}}" }` |
| `params` | 参数表单定义；为空时选择菜单项直接创建并执行 |
| `command` | 在 login shell 中执行的命令模板 |
| `readyPattern` / `readyTimeoutMs` | daemon 模式的就绪判定：匹配日志正则，或延迟后视为就绪 |
| `checkCommand` / `installCommand` | 检测与安装底层 CLI |

模板占位符：

- `{{params.<key>}}`、`{{context.<key>}}`、`{{node.id}}`：原样替换；支持 `||` 兜底（如 `{{basename:context.cwd || params.target}}`）。
- `{{shell:...}}`：按 POSIX 单引号做安全转义，含空格、引号、换行的 prompt 或路径不会破坏命令。
- `{{parent.output}}`：父节点最近一次 stdout；`{{parent.outputFile}}` 为其落盘文件路径，适合传递超长文本。
- `{{output.json.<path>}}`、`{{output.trim}}`、`{{output.lastLine}}`：在 `provides` 中提取节点运行期 stdout 产出（解析自纯 stdout，不与 stderr 日志混淆），节点成功后自动持久化并向下继承上下文。

### 内置插件

仓库根目录 `plugins/` 提供通用内置插件（与核心解耦，用 `tmind tool install ./plugins` 安装）：

| 插件 | 分类 | 模式 | 说明 |
| :--- | :--- | :--- | :--- |
| `project-dir` | 工作区 | oneshot | 选择项目目录，向下提供 `cwd` |
| `git-worktree` | 工作区 | oneshot | 通过独立 CLI + `git worktree` 幂等创建或复用独立分支工作树（并发安全、支持依赖自动同步/CoW 克隆/软链、`.worktree.json` 及初始化命令），向下提供 `cwd`、`branch`、`repoRoot` |
| `git-commit` | 工作区 | oneshot | 通过独立 CLI 自动暂存变更并调用 T3 Code（或内置规则 / 自定义命令）生成提交信息完成 Git 提交，无变更时可自动跳过，向下提供 `cwd`、`branch`、`repoRoot`、`commit` |
| `git-merge` | 工作区 | oneshot | 通过独立 CLI 将开发分支合并到主干分支，遇冲突自动调用 AI（Claude Code / Codex / 自定义命令）解决并校验提交，完成后可自动删除本地/远程开发分支及关联 Worktree，向下提供主干 `cwd`、`branch`、`repoRoot` |
| `git-push` | 工作区 | oneshot | 通过独立 CLI 将本地分支推送到远程仓库，支持自动建立上游跟踪、安全强推（`--force-with-lease`）、推送标签、无新提交跳过与演练模式，向下提供 `cwd`、`branch`、`repoRoot`、`commit`、`remote`、`remoteBranch` |
| `shell-command` | 开发 | oneshot | 执行任意 Shell 命令 |
| `node-service` | 开发 | daemon | 在 `cwd` 中启动 Node 服务 |
| `midscene` | 测试 | oneshot | 通过独立 CLI 封装 Midscene.js 通用视觉 AI 自动化测试（Web / Android / iOS），支持已有 YAML/配置执行、自然语言快速测试、AI 生成 YAML、全局视觉模型配置弹窗与可视化 HTML 报告收集 |
| `smoke-testcase` | 测试 | oneshot | 通过独立 CLI + 统一 Agent 结合工作区改动与文档生成本地分层冒烟测试用例树（`treeViewFile`），支持导图直接编辑、分支局部对话更新与复用（不依赖远程同步），可直接向下游测试节点传递 |
| `agent-cli` | AI | config | 统一配置强推理（coding）、均衡（balanced）、轻量（fast）三档全局 Agent 模型与推理强度 |
| `prompt` | AI | oneshot | 声明自然语言 Prompt 指令节点，运行到该节点时交由监工按指令调用已安装插件或命令执行，完成后回传结果并继续下游 |
| `t3-thread` | AI | oneshot | 在 `cwd` 中启动 t3 开发任务 |
| `t3-session` | AI | oneshot | 创建并关联 T3 Code 对话线程（支持暂停流水线，打开 T3 进行人工对话开发后再继续下游） |

所有插件均为普通 JSON 清单；其余业务或自定义插件可维护在独立插件仓库中，通过 `tmind tool install <path>` 安装使用。

---

## 数据目录

默认位于 `~/.tmind/`，可用环境变量 `TMIND_HOME` 覆盖：

```text
~/.tmind/
├── tools/        # 已安装工具清单
├── workflows/    # 已保存工作流
├── templates/    # 已保存模板
└── runs/         # 运行期输出文件
```

---

## 仓库结构

```text
tmind/
├── packages/
│   ├── core/     # 领域模型、ToolRegistry、WorkflowStore、ExecutionEngine
│   ├── server/   # Hono HTTP API + WebSocket 实时推送 + 系统目录选择
│   ├── web/      # Vite + React + @xyflow/react 画布
│   └── cli/      # tmind 命令行入口
├── plugins/      # 内置通用工具插件与 CLI（与核心解耦）
└── docs/         # UI 规范与技术方案
```

技术栈：TypeScript、pnpm workspace、Hono、ws、React 19、`@xyflow/react`、`d3-hierarchy`、Reicon、Geist。

---

## 开发

```bash
pnpm build        # 全量构建（core → server → web → cli）
pnpm typecheck    # 全量类型检查
pnpm tmind        # 用已构建产物启动工作台
pnpm dev          # 前端 dev server（5173，/api 与 /ws 代理到 5456）
```

前端热更新：一个终端跑 `pnpm tmind` 提供后端与已构建页面，另一个终端跑 `pnpm dev`，在 http://127.0.0.1:5456 调试界面。

## 文档

- [PRD.md](PRD.md) — 产品定位与功能清单
- [docs/TECH-DESIGN.md](docs/TECH-DESIGN.md) — 架构、Manifest 协议、执行引擎、API
- [docs/UI-rule.md](docs/UI-rule.md) — 界面视觉与交互规范
