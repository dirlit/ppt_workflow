---
name: ppt-workflow-v3
description: Native PowerPoint + open-source motion arsenal workflow (pure Python pptwf CLI).
---
# 幻灯工坊 v3 (`pptwf`) 主技能入口

唯一真源：`workspaces/{research,competition,template}/decks/<id>/deck.pptx` + `deck.manifest.json`。
禁止引入 Node/TS、自研画布、假 `DeckIR` 或常驻 PPT MCP；禁止修改外置 `ppt-master` 源码或注册其 `SKILL.md`。

## 严格单向 4-Stage 合流与 12 条 CLI 命令
- `pptwf setup [--check-only] [--with-effects]`：一键安装并 SHA-256 验签外置引擎，或执行只读环境体检。
- `python -m pptwf ingest <files...>`：盘点素材；无摄影图纯论文静默路由至纯矢量动效（`016` 扫光 / `008` / `021`）。
- `python -m pptwf build --workspaces-root <dir> --stream <kind> --deck-id <id> [--svg-dir ...] [--hero-slides ...] [--live-reload N]`：在 `staging/deck.next.pptx` 执行单向 4-Stage（Stage 1 `ppt-master v8.2` → Stage 2 `lxml` 整页移植 → Stage 3 `OfficeCLI v1.0.169` `.glb` 3D `!!wf3d_<id>` / `Slide Zoom` / `chartBuild=series` / 转场 → Stage 4 L1/L2/L3 真机验收与原子热重载）。
- `python -m pptwf graft` / `unlock`：RAW ZIP 字节级单页嫁接（自动保护 `manual-locked` 手改页），以及显式人工解锁指定页并刷新语义指纹。
- `python -m pptwf preflight <deck.pptx> [--with-officecli]`：L1 静态预检（内嵌 CFF `.otf`、悬空 `spid`、双 `<p:transition>`、Chart/OMML 零 `!!`、中英语速、WCAG 对比度）。
- `python -m pptwf qa <deck.pptx> --qa-dir <dir> [--live] [--hero-slides ...] [--beat-slides ...]`：L1/L2（`lxml hidden="1"` 点击步进 + 1920×1080 逐页 PNG）/L3（1–4 页切片 `CreateVideo` 零 `ffmpeg` 动态审帧）。
- `python -m pptwf reload` / `rollback`：安全热重载（`pres.Saved==False` 必抛 `DirtyUserSessionError`）与 `<0.2s` 快照比特还原。

- `python -m pptwf distill <source.pptx> --slides 1-3 --name <name> [--out-dir <dir>] [--smoke-live]`：蒸馏外部 `.pptx` 动效为最小 `reference/effect.pptx` + `spec.json` + ≤15 行 `recipe.md`。
- `python -m pptwf style-clone <ref1.pptx> [ref2.pptx ...] --out <json>`：1–N 参考 `.pptx` 混合风格提取（记录主参考优先与冲突归因），供 `ppt-master` 消费。
- `python -m pptwf manim-slice --bg-hex <#RRGGBB> --steps <N> [--script <py>] --out-dir <dir>` 与可选 `engine_smartart.py`（仅 7 项 SmartArt CLI 白名单，永不挂 MCP）：无 `manim`/`ffmpeg` 自动静默降级为多页 `!!wfm_` 原生 Morph。

## 安全与不可变快照规则
- 每次写盘前必落不可变快照 `snapshots/snap_<ts>.pptx`，随时 `python -m pptwf rollback` 比特级还原。
- 手改页经 XML+`<p:timing>` SHA-256 自动晋升 `manual-locked`，AI 改其他页时采用 RAW ZIP 字节直拷，手改页零变动；页内原地改字严守 `<a:spLocks>` 与 `@lock` 块级保护。
- 真机已打开且 `pres.Saved == False` 时必抛 `DirtyUserSessionError` 硬阻断覆盖；`Presentations.Count > 0` 绝不调用 `app.Quit()`。

## 按需渐进加载（禁止首轮全量塞上下文）
- 美学风格手册：`docs/art-references/`（按需仅读目标单流 1 份）。
- 动效配方卡：外置 `assets/ppt-effects/effects/<NNN>_*/` 或 `recipes/<name>/recipe.md`（优先使用 `ingest` 输出的 `resolved_effect_dirs` 或 `resolve_effect_dir` 按编号前缀解析，仅读命中配方 ≤15 行摘要）。
- 科研机制图规则卡：`docs/rules/sci-diagram-card.md`（4 阶段矢量重绘 + 原子栅格 5 项硬声明，按需加载）。
