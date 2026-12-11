# tmind 技术方案设计

## 1. 架构总览

采用 pnpm Workspace Monorepo 结构，实现**核心引擎、工具注册表、本地服务、Web 前端与 CLI 入口**清晰分层，同时可打包为一个全局可执行命令 `tmind`。

```text
tmind/
├── packages/
│   ├── core/          # 领域模型、Tool Manifest 协议、ToolRegistry、WorkflowStore、ExecutionEngine
│   ├── server/        # Hono HTTP API + WebSocket 实时推送 + 系统原生目录选择桥接
│   ├── web/           # Vite + React + @xyflow/react + Reicon + Geist 极简导图界面
│   └── cli/           # `tmind` 命令行入口（组合 core + server + web 静态资源）
├── plugins/           # 与 tmind 核心解耦的内置通用 CLI 工具清单（通过 tmind tool install ./plugins 安装）
│   ├── project-dir.json
│   ├── git-worktree.json
│   ├── git-commit.json
│   ├── git-merge.json
│   ├── git-push.json
│   ├── node-service.json
│   ├── shell-command.json
│   └── t3-thread.json
├── docs/
│   ├── UI-rule.md
│   └── TECH-DESIGN.md
├── AGENTS.md
└── PRD.md
```

---

## 2. 核心解耦设计：Tool Manifest 协议

`tmind` 核心不内置任何具体业务工具。每个右键菜单选项都是一个独立的 `ToolManifest` JSON 文件，安装后存放在 `~/.tmind/tools/<id>.json`（同时支持当前工作目录 `.tmind/tools/*.json` 覆盖/补充）。

### 2.1 ToolManifest Schema

```ts
export interface ToolParamField {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'directory' | 'file' | 'select' | 'boolean' | 'number';
  required?: boolean;
  default?: string | number | boolean;
  placeholder?: string;
  options?: Array<{ label: string; value: string }>;
}

export interface ToolManifest {
  id: string;                        // 唯一标识，如 "project-dir"、"t3-thread"
  name: string;                      // 右键菜单与节点显示名
  category: string;                  // 菜单一级分组，支持多级路径如 "AI/Agent" 或单级 "开发"
  icon?: string;                     // Reicon 图标名
  mode: 'oneshot' | 'daemon';        // 一次性任务 或 常驻进程
  /**
   * 决定在哪些父节点右键菜单中可见：
   * - ["root"]：仅在工作流根节点右键可见
   * - ["*"]：所有节点右键均可见
   * - ["capability:cwd"]：仅在上下文已提供 cwd 的节点（及其后代）可见
   * - ["tool:<id>"]：仅在指定工具节点下可见
   */
  applicableParents?: string[];
  /**
   * 节点向子节点提供的上下文键值（模板表达式）
   * 例如：{ "cwd": "{{params.path}}" }
   */
  provides?: Record<string, string>;
  /**
   * 节点标题模板，例如 "{{params.path}}" 或默认取 name
   */
  titleTemplate?: string;
  /**
   * 弹窗参数表单定义；为空时右键选择后直接创建并执行
   */
  params?: ToolParamField[];
  /**
   * 要执行的 CLI 命令模板（通过 login shell 执行，自动解析 PATH）
   * 支持占位符：{{params.<key>}}, {{context.<key>}}, {{parent.output}}, {{node.id}}
   * 支持安全转义过滤器：{{shell:params.prompt}}
   */
  command: string;
  /**
   * daemon 模式下判定“已就绪”的日志正则，匹配后触发子节点执行
   */
  readyPattern?: string;
  /**
   * daemon 模式下无 readyPattern 时的就绪延迟（ms），默认 1500
   */
  readyTimeoutMs?: number;
  /**
   * 检查底层 CLI 是否可用的命令（返回码 0 视为可用）
   */
  checkCommand?: string;
  /**
   * 一键安装底层 CLI 的命令
   */
  installCommand?: string;
}
```

### 2.2 模板渲染与安全转义

- `{{params.foo}}`：原样替换参数值。
- `{{shell:params.foo}}`：进行 POSIX 单引号安全转义（`'...'`），防止 prompt 或路径中含空格/引号/换行导致 shell 注入或语法错误。
- `{{context.cwd}}`：从当前节点向上追溯最近的 `provides.cwd`；若无则回退到 `process.cwd()`。
- `{{parent.output}}`：父节点最近一次运行的 `stdout` 内容（同时提供 `{{parent.outputFile}}`，将父节点输出落盘至临时文件，方便超长文本传递给下游 CLI）。

---

## 3. 工作流数据结构（WorkflowDocument）

保存路径默认 `~/.tmind/workflows/<id>.json`（也可通过 `tmind run ./path/to/flow.json` 直接运行任意路径文件）。

```ts
export interface WorkflowNode {
  id: string;
  parentId: string | null;           // 根节点为 null
  kind: 'root' | 'tool';
  toolId?: string;                   // kind === 'tool' 时必填
  title: string;                     // 节点展示名
  params: Record<string, unknown>;   // 用户填写的表单参数
  createdAt: string;
}

export interface WorkflowDocument {
  version: 1;
  id: string;
  name: string;
  updatedAt: string;
  nodes: WorkflowNode[];
}
```

节点在画布中的位置不依赖手工坐标硬编码，由前端基于树拓扑使用 `d3-hierarchy` 自动计算整齐的横向思维导图坐标（保留用户手动微调时的平滑重排），保证结构永远清晰、留白均匀。

---

## 4. 核心执行引擎（ExecutionEngine）

`packages/core` 中的 `ExecutionEngine` 被 `server`（Web 实时模式）和 `cli`（`tmind run` 无头模式）共同复用。

### 4.1 节点运行状态机

`idle` → `running` → (`ready` [仅 daemon] | `success` | `failed` | `stopped`)

### 4.2 两种执行入口

1. **单节点即时执行（Web 模式“创建即自动执行”）**：
   - 前端创建节点后，POST `/api/workflows/:id/nodes` 写入节点，并立即触发 `engine.runNode(workflow, nodeId)`。
   - 若该节点存在直接父节点且父节点已有运行输出，引擎自动注入 `parent.output` 与继承链 `context`。
   - 同一父节点下连续创建多个子节点时，各子节点各自启动独立子进程，天然**同级并行**。

2. **整棵树 / 子树执行（`tmind run` 与 Web 端“运行工作流”）**：
   - 从目标根节点出发：
     ```ts
     async function runSubtree(nodeId) {
       const children = getChildren(nodeId);
       await Promise.all(
         children.map(async (child) => {
           const outcome = await runSingleNodeUntilReadyOrExit(child);
           if (outcome.canContinue) {
             await runSubtree(child.id);
           }
         })
       );
     }
     ```
   - `oneshot` 节点：`exitCode === 0` 时 `canContinue = true`。
   - `daemon` 节点：输出匹配 `readyPattern`（或超过 `readyTimeoutMs` 仍存活）即标记 `ready` 且 `canContinue = true`，不阻塞下游子节点，同时进程保持后台运行直到被显式停止或整次 `run` 结束清理。

### 4.3 进程组管理与清理

- 使用 `spawn(shell, ['-lc', renderedCommand], { cwd, env, detached: true })` 启动子进程。
- 停止节点或退出程序时，通过 `process.kill(-child.pid, 'SIGTERM')`（超时升级 `SIGKILL`）杀死整个进程组，确保如 `npm run dev` / `t3 serve` 派生的孙进程不会残留。
- 所有输出通过 EventEmitter 广播 `node:state` 与 `node:log` 事件：
  - Web 模式下由 `server` 通过 WebSocket 推送给前端；
  - CLI 模式下直接格式化输出到终端（带节点名前缀，并行日志清晰可辨）。

---

## 5. 本地服务与原生目录选择（packages/server）

- **HTTP API (Hono)**：
  - `GET/POST/PUT/DELETE /api/workflows` & `/api/workflows/:id`
  - `POST /api/workflows/:id/save-as`（将当前工作流另存为新工作流）
  - `GET/POST/DELETE /api/templates` & `POST /api/templates/:id/use`（将工作流保存为模板、基于模板实例化新工作流）
  - `POST /api/workflows/:id/nodes`（创建节点，默认 `autoRun: true` 即刻执行）
  - `PATCH /api/workflows/:id/nodes/:nodeId`（编辑节点标题/参数并可选立即重跑）
  - `DELETE /api/workflows/:id/nodes/:nodeId`（删除节点及其子树并停止运行中的进程）
  - `POST /api/workflows/:id/nodes/:nodeId/run` / `/stop`
  - `POST /api/workflows/:id/run` / `/stop`
  - `GET /api/tools`（返回已安装工具清单及本机 CLI 可用状态）
  - `POST /api/tools/install`（传入本地文件/目录路径或直接传入 JSON manifest 安装工具）
  - `POST /api/tools/:id/install-cli`（执行工具声明的 `installCommand` 安装底层 CLI）
  - `DELETE /api/tools/:id`
  - `POST /api/system/pick-directory`（macOS 调用 `osascript` 唤起系统原生文件夹选择器，返回绝对路径；非 macOS 降级返回目录浏览接口）
  - `GET /api/system/fs-list?path=...`（用于路径输入自动补全或跨平台目录选择）
- **WebSocket (`/ws`)**：
  - 实时推送全量/增量节点运行态、输出日志流、工具列表变更事件。

---

## 6. 前端界面设计（严格遵循 `docs/UI-rule.md`）

1. **视觉体系**：
   - 背景：`#FFFFFF` 纯白画布 + 极轻中性灰 `#F5F5F7` 浮层/控件面。
   - 文本：主文 `#181818`，次文 `#6A6A6A`；全局加载 `Geist` 字体；标题 `18px / 600`，正文 `14px / 400-500`。
   - 强调色：仅在核心主按钮、运行态激活点、选中态描边使用单一强调色 `#0071E3`（成功/失败用极简圆点语义指示，不出现大面积高饱和色块）。
   - 严禁大框套小框、嵌套卡片、分割线堆砌、副标题/标语/次级标签/解释文字。
2. **思维导图画布（React Flow + d3-hierarchy）**：
   - 极简圆角节点（圆角 `16px`），单层扁平布局：Reicon 18px 图标（置于 24×24 透明盒）+ 节点名 + 极简状态点。
   - 次要操作按钮（重跑、停止、删除）默认隐藏，仅在鼠标悬停或节点选中时淡入显示（按意图显示）。
   - 平滑贝塞尔连线（`#D2D2D7`），无多余网格噪点。
3. **桌面端多级右键菜单**：
   - 全部一级分类与二级工具项由 `/api/tools` 动态生成，按当前右键节点的 `applicableParents` 自动过滤。
   - 完整实现：
     - **开启延时**（100ms）：避免鼠标快速划过父项时闪烁打开子菜单；
     - **关闭延时**（200ms）：鼠标短暂离开时平滑缓冲；
     - **安全三角区（Safe Triangle）**：记录父菜单项触发点与子菜单上下左/右边界顶点形成的三角形，用向量叉积（点在三角形内判定）在鼠标朝子菜单斜向移动时锁定当前子菜单不误切换。
4. **参数弹窗 & 实时输出抽屉 & 工具管理面板**：
   - 大弹窗圆角 `28px`，大留白（内边距 `32px`，元素间距严格 `4px` 倍数）。
   - 无冗余说明文案，仅呈现字段名与控件；提交主按钮点击后关闭弹窗并自动执行节点。
   - 点击节点时右侧无框抽屉滑出，展示实时命令输出与重跑/停止按钮。

---

## 7. 内置通用插件包（`plugins/`）

为提供开箱即用的通用开发能力且保持与核心零耦合，在项目根目录 `plugins/` 下提供 8 个内置 JSON 清单，用户可通过 `tmind tool install ./plugins` 一键安装到 `~/.tmind/tools/`：

1. `project-dir.json` — 项目目录（`category: "工作区"`，`applicableParents: ["root", "*"]`，`provides.cwd`，`directory` 选择器）
2. `git-worktree.json` — Git Worktree（`category: "工作区"`，`mode: "oneshot"`，调用 `git-worktree-cli`）
3. `git-commit.json` — Git 自动提交（`category: "工作区"`，`mode: "oneshot"`，调用 `git-commit-cli`）
4. `git-merge.json` — Git 合并主干（`category: "工作区"`，`mode: "oneshot"`，调用 `git-merge-cli`）
5. `git-push.json` — Git 推送远程（`category: "工作区"`，`mode: "oneshot"`，调用 `git-push-cli`）
6. `node-service.json` — 启动 Node 服务（`category: "开发"`，`mode: "daemon"`，`applicableParents: ["capability:cwd"]`，支持自定义脚本如 `npm run dev`）
7. `shell-command.json` — 执行 Shell 命令（`category: "开发"`，`mode: "oneshot"`，`applicableParents: ["*"]`）
8. `t3-thread.json` — T3 开发任务（`category: "AI"`，`mode: "oneshot"`，调用 `agent-cli start`）

其余业务或外部插件维护在独立插件仓库中，通过同一 `tmind tool install <dir>` 协议加载。
