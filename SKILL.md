---
name: ppt-workflow-v3
description: Native PowerPoint + open-source motion arsenal workflow (pure Python pptwf CLI v3.1).
---
# 幻灯工坊 v3.1 (`pptwf`) 主技能入口

唯一真源：`workspaces/{research,competition,template}/decks/<id>/deck.pptx` + `deck.manifest.json`。
禁止引入 Node/TS、自研画布、假 `DeckIR` 或常驻 PPT MCP；禁止修改外置 `ppt-master` 源码或注册其 `SKILL.md`。

## 默认零翻源码工作流（Zero-Grep AX，禁止先 grep `pptwf/*.py`）
1. **首轮拉契约**：运行 `pptwf schema`（`<100ms`），直接获取全部 17 条 CLI 与 `plan.json` 动作定义。
2. **盘点素材**：运行 `pptwf ingest <files...>`，获取 `resolved_effect_dirs` 与纯矢量/摄影路由。
3. **声明式编排**：写出 `plan.json` 并运行 `pptwf run plan.json`（单进程 + 写前自动快照），按序执行 `svg_build` → `transplant`（支持 `effect_id` 如 `"016_sweep_glow"` 自动解析）→ `patch_text` → `transition`（纯 `lxml` `<50ms`）→ `stage3_batch`（单次 `officecli batch`）→ `preflight` / `qa` / `reload`。

## 原子 CLI 速查（单步调用）
- `pptwf setup [--check-only] [--with-effects]`：安装并 SHA-256 验签外置引擎，或只读体检。
- `pptwf transplant <deck.pptx> (--effect-id ID | --source-pptx FILE) [--target-slide N] [--layout-mode isolated_layout]`：独立母版/主题整页移植。
- `pptwf patch-text <deck.pptx> --slide N --shape <id|name> --text <str>`：遵循 `<a:spLocks>`/`@lock` 原地改字。
- `pptwf transition <deck.pptx> --slide N --transition morph|fade|push|wipe|cut|none`：纯 `lxml` 单遍写转场（零 `!!` 污染、零跨页改写）。
- `pptwf build` / `graft` / `unlock` / `preflight [--with-officecli]` / `qa [--live]` / `reload` / `rollback` / `distill` / `style-clone` / `manim-slice`。
- Python 顶层门面：`from pptwf import run_plan, get_cli_schema, transplant_effect_slide, patch_slide_text_inplace, set_slide_transition, ...`（`__version__ == "3.1.0"`）。

## 安全、不可变快照与按需加载
- 每次写盘前必落不可变快照 `snapshots/snap_<ts>.pptx`，随时 `pptwf rollback` 比特级还原。
- 手改页经 Clark 语义树哈希自动晋升 `manual-locked`（抗外部 `OfficeCLI` `xmlns` 上提误锁），AI 改其他页采用 RAW ZIP 字节直拷；真机 `pres.Saved == False` 必抛 `DirtyUserSessionError`，`Presentations.Count > 0` 绝不 `app.Quit()`。
- 按需加载：`docs/art-references/`（仅读单流 1 份）、外置 `assets/ppt-effects/effects/<NNN>_*/` 或 `recipes/<name>/recipe.md`（仅读命中配方）、`docs/rules/sci-diagram-card.md`。
