# Agent Trajectory 工程约定

使用、构建与本地开发见 [README](README.md#本地开发)，验证命令见[验证](README.md#验证)。修改准则（只读约束、`install-hooks` 例外、合成 fixture、提交前检查）以[贡献指南](CONTRIBUTING.zh-CN.md)为准。

## Agent skills

### Issue tracker

本地 Markdown tracker：spec 与票据写在 `.scratch/<feature-slug>/`（不入库）。见 `docs/agents/issue-tracker.md`。

### Triage labels

默认五个 triage 角色（`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`）。见 `docs/agents/triage-labels.md`。

### Domain docs

single-context：根目录 `GLOSSARY.md` 与 `docs/adr/`。见 `docs/agents/domain.md`。
