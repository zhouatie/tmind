UI 风格参考 项目根目录下的docs/UI-rule.md
右键菜单所有option都对应一个cli工具。tmind可以安装这些cli工具。不要让tmind与任何cli插件耦合。
插件与tmind不要有耦合，不过插件需要tmind提供相关能力，但是不要定制化。
tmind 主仓库的 plugins/ 存放通用、适合内置并随主仓库一并开源的插件（后续适合内置的通用插件也应放到这里一并开源）；仅特定业务、私有或不适合内置开源的插件放到独立仓库（../tmind-plugins）维护，不要提交到 tmind 主仓库。
禁止将git worktree 分支推送到远程
