UI 风格参考 项目根目录下的docs/UI-rule.md
右键菜单所有option都对应一个cli工具。tmind可以安装这些cli工具。不要让tmind与任何cli插件耦合。
插件与tmind不要有耦合，不过插件需要tmind提供相关能力，但是不要定制化。
tmind 主仓库的 plugins/ 仅保留内置通用插件（git-worktree、git-commit、git-merge、git-push、project-dir、node-service、shell-command、t3-thread）；其他/业务插件统一放到独立仓库（../tmind-plugins）维护，禁止提交到 tmind 主仓库。
禁止将git worktree 分支推送到远程
