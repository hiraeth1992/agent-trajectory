# Issue tracker: Local Markdown

Issues and specs for this repo live as markdown files in `.scratch/`.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Triage state is recorded as a `Status:` line near the top of each issue file
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/` (creating the directory if needed).

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path or the issue number directly.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per ticket.

- **Map**: `.scratch/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `.scratch/<effort>/issues/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the ticket type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `claimed`/`resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `.scratch/<effort>/issues/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim**: set `Status: claimed` and save before any work.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
- **Closed tickets**: `Status: done` and `Status: superseded by <取代者>` are closed; skip them when scanning the frontier.

## 本仓库说明

- 目前没有 `.scratch/`，首次发布 spec 或票据时创建 `.scratch/<feature-slug>/`。
- 票据只留本机：本仓库公开，`.scratch/` 由本仓库 `.gitignore` 显式忽略；不要 `git add -f`，也不要把票据内容贴进公开的 Issue 或 PR。
- 外部 GitHub Issue 需要进入 skill 工作流时，由维护者转写为 `.scratch/<feature>/spec.md` 并在文首注明原 issue 编号；skill 不直接读写 GitHub。
- 外部经 GitHub Issues 和 Pull Request 提交的内容按[贡献指南](../../CONTRIBUTING.zh-CN.md)处理，不属于本 tracker。
- `Status:` 行写在标题下第一行，不加粗。取值：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix` 五个 triage 角色，另加 `done`（已完成）和 `superseded by <取代者>`（被取代）表示已关闭；安装 `triage` 后以 `docs/agents/triage-labels.md` 为准。
- 关闭票据就是把 `Status:` 改为 `done` 或 `superseded by <取代者>`，说明追加在文件末尾 `## Comments` 下。`/wayfinder` 的 effort 票据只用 `claimed` / `resolved`，不套用上面的取值。
