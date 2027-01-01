---
name: ppt-workflow-v3
description: Native PowerPoint + open-source motion arsenal workflow (pure Python pptwf CLI v3.2.0).
---
# 幻灯工坊 v3.2.0 (`pptwf`) 主技能入口

唯一真源：`workspaces/{research,competition,template}/decks/<id>/deck.pptx` + `deck.manifest.json`。
禁止引入 Node/TS、自研画布、假 `DeckIR` 或常驻 PPT MCP；禁止修改外置 `ppt-master` 源码或注册其 `SKILL.md`。

## 职责边界（瘦身归位）
- **通用 PowerPoint 编辑**：查 `officecli help pptx`，全部通过受保护透传 **`pptwf ocli-batch <deck.pptx> <commands.json>`**（或 `plan.json` 的 `stage3_batch.commands`）执行 `add/set/remove/move/swap/query`；自动走唯一写盘事务门、伴生快照、锁校验与非目标页 RAW ZIP 隔离。
- **`pptwf` 4 项上游做不到的特种能力**：
  1. **零翻包结构/媒体透视**：`pptwf shapes`（递归 `<p:grpSp>` 仿射换算 `abs_box_emu` + `off_slide`）与 `pptwf media`（共享底图与前景图盘点）。
  2. **跨页平滑副本同步改字**：`pptwf replace-text`（`exact`/`substring`/`--dry-run`，自动命中组合与画布外副本，保 `<a:rPr>`，锁页整批 fail-fast）。
  3. **底图/图片精准替换**：`pptwf replace-media`（`--media-part` 原地换共享底图不膨胀；`--slide N --target bg|ID` 克隆独立媒体不误伤共享页）。
  4. **独立母版移植、毫秒转场与字体/OOXML 体检**：`pptwf transplant`、`pptwf transition`（`--dur-ms`）、`pptwf preflight`（含本机缺失字体 `MISSING_FONT` 审计）。

## 默认零翻源码工作流（Zero-Grep AX）
1. **首轮拉契约**：运行 `pptwf schema`（`<100ms`），获取全部 CLI 与 `plan.json` 动作定义；通用元素属性查 `officecli help pptx`。
2. **盘点素材与结构**：运行 `pptwf ingest <files...>`、`pptwf shapes <deck.pptx>`、`pptwf media <deck.pptx>`、`pptwf preflight <deck.pptx>`。
3. **声明式编排**：写 `plan.json` 并运行 `pptwf run plan.json`（单进程 + 唯一写盘事务门），按序执行 `svg_build` → `transplant` → `patch_text` / `replace_text` / `replace_media` → `transition` → `stage3_batch`（支持 `actions` 与受保护原生 `commands`）→ `preflight` / `qa` / `reload`。

## 事务门、伴生快照与工具升级
- 所有写入口（`transplant` / `patch-text` / `replace-text` / `replace-media` / `ocli-batch` / `transition` / `graft` / `run` / `build`）均自动探测同目录 `deck.manifest.json`：写前检锁并落伴生快照，写后同步写回；`pptwf rollback` 比特级还原。
- 运行期不再对 OfficeCLI 做 SHA-256 硬拦截；`pptwf setup --upgrade-officecli` 可拉取 GitHub 最新 Release 并按官方 `SHA256SUMS` 校验防损坏。
- 按需加载：`docs/art-references/`（仅读单流 1 份）、外置 `assets/ppt-effects/effects/<NNN>_*/` 或 `recipes/<name>/recipe.md`、`docs/rules/sci-diagram-card.md`。
