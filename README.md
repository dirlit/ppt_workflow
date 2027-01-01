# ppt-workflow (`pptwf`) v3.2.0

Pure-Python native PowerPoint + open-source motion arsenal workflow.  
**单一真源（`deck.pptx` + `deck.manifest.json`）· 零 Node/TS 画布 · 零假 `DeckIR` · 零常驻 PPT MCP。**

## 核心定位：瘦身归位 + 4-Stage 单向原生兵器库

1. **Stage 1 — 设计与排版（`ppt-master`）**：SVG/数据图表到原生 `.pptx` 骨架与多参考风格混合（`style-clone`）。
2. **Stage 2 — 整页动效移植与精准编辑（纯 `lxml` OPC）**：独立母版/主题整页移植、递归 `<p:grpSp>` 仿射结构/画布外透视（`shapes`）、共享媒体盘点与原地/隔离换图（`media`/`replace-media`）、跨页 Morph 副本同步改字（`replace-text`），所有写入口统一经唯一写盘事务门自动保护手改页与特效页。
3. **Stage 3 — 受保护通用透传 + 原生 3D / Morph / Zoom（纯 `lxml` + `OfficeCLI`）**：通用编辑通过 `pptwf ocli-batch`（`stage3_batch.commands`）受保护透传 `OfficeCLI`；纯 `lxml` `<50ms` 转场（支持 `p14:dur` 毫秒时长）、`.glb` 3D `!!wf3d_`、Slide Zoom、图表 `chartBuild=series` 与按需 7 项原生 SmartArt 白名单。
4. **Stage 4 — 真机视觉验收与安全热重载（Windows COM）**：L1 静态预检（含本机与主题缺字体审计）+ L2 1920×1080 逐页 PNG + L3 零 `ffmpeg` 切片 `CreateVideo` 审帧 + `DirtyUserSessionError` 写保护热重载。

## 系统要求

| 能力范围 | 支持平台 | 说明 |
| --- | --- | --- |
| **Stage 1–3 离线构建 / 嫁接 / 蒸馏 / 预检 / 风格克隆** | Windows / macOS / Linux（Python 3.11+） | 全平台可用，无需安装 PowerPoint |
| **Stage 4 真机热重载 / L2 PNG / L3 视频审帧** | Windows + Microsoft PowerPoint (Office 16+) | 依赖 `pywin32`（`pyproject.toml` 已限定 `sys_platform == "win32"`） |

## 3 分钟开箱安装

```bash
git clone https://github.com/dirlit/ppt_workflow
cd ppt_workflow
pip install -e .
pptwf setup --with-effects
pptwf setup --check-only
```

- `pptwf setup --with-effects` 依据 `sidecar.lock.json` 按当前 OS/CPU 架构自动下载并校验 `OfficeCLI` SHA-256（支持 `--upgrade-officecli` 拉取 GitHub 最新 Release 并按官方 `SHA256SUMS` 校验防损坏；运行期不再做 SHA-256 硬拦截）、按锁版本浅克隆 `hugohe3/ppt-master` 至外置引擎目录，并拉取锁定 commit 的 `HY-hue113/ppt-effects` `effects/` 配方目录（刻意移除副本顶层 `SKILL.md` 以防污染 Agent 上下文）。
- `pptwf setup --check-only` 为纯只读环境体检，输出结构化 JSON 诊断（非 Windows 平台明确提示 `NON_WINDOWS_OFFLINE_ONLY`；`pptwf qa --live` 在非 Windows 上返回退出码 `2` 且不建空目录，拆清 `l1_preflight_passed` 与 `live_visual_passed`）。
- **环境建议**：推荐在独立虚拟环境（`venv` / `conda`）中执行 `pip install -e .`；仓库中的 `verify.mjs` 仅为开发测试 4 路并行调度垫片，运行 `pptwf` 无需 Node.js（也可直接跑 `python -m unittest discover -s tests`）。

## 挂接 AI Agent（Zero-Grep AX）

执行 `pip install -e .` 后，任意目录均可直接运行 `pptwf`。将仓库根目录的 **`SKILL.md`**（≤45 行，<2K tokens）挂接为 Agent 技能入口，Agent 首轮调用 `pptwf schema` 即可获得全部 22 条命令与 `plan.json` 契约，无需翻阅源码。

## 22 条 CLI 命令速查表

| 命令 | 用途 |
| --- | --- |
| `pptwf schema` | 输出紧凑机器可读 CLI 与 `plan.json` 契约（`<100ms`） |
| `pptwf run <plan.json>` | 单进程声明式执行多步计划，经唯一写盘事务门自动快照与同步 manifest |
| `pptwf setup [--check-only] [--with-effects] [--refresh] [--upgrade-officecli]` | 安装/升级并校验外置引擎，或执行只读环境体检 |
| `pptwf ingest <files...>` | 盘点输入素材并计算纯矢量 / 摄影路由与 `resolved_effect_dirs` |
| `pptwf shapes <deck.pptx> [--slide N]` | 纯 `lxml` 零翻包列出各页形状（递归 `<p:grpSp>` 仿射 `abs_box_emu` 与 `off_slide`） |
| `pptwf media <deck.pptx>` | 盘点 `ppt/media/*` 字节大小与各页 `bg` / `pic` 共享引用关系 |
| `pptwf replace-text <deck.pptx> --find STR --replace STR [--slides N...] [--match exact\|substring] [--dry-run]` | 跨页同步改字（穿透组合与画布外 Morph 副本，保 `<a:rPr>`，锁页/锁形状整批 fail-fast） |
| `pptwf replace-media <deck.pptx> --image FILE (--media-part PART \| --slide N --target bg\|ID_OR_NAME)` | 原地替换共享底图（零体积膨胀）或单页隔离克隆替换媒体 |
| `pptwf ocli-batch <deck.pptx> <commands.json>` | 受保护 `OfficeCLI` 通用批处理透传（`add/set/remove/move/swap/query` + 事务门 + RAW ZIP 隔离） |
| `pptwf transplant <deck.pptx> (--effect-id ID \| --source-pptx FILE)` | 独立母版/主题整页移植，自动登记 `effect-transplant` 并位移旧索引 |
| `pptwf patch-text <deck.pptx> --slide N --shape <id\|name> --text <str>` | 段落感知原地改字（`\n` 保留 `<a:pPr>`/`<a:rPr>`，遵循锁与失败候选回显） |
| `pptwf transition <deck.pptx> --slide N --transition <kind> [--dur-ms MS]` | 纯 `lxml` 单遍写转场（支持 `p14:dur` 毫秒时长，拦截受保护页 `morph`） |
| `pptwf build --workspaces-root <dir> --stream <kind> --deck-id <id>` | 在暂存文件上执行单向 4-Stage 构建与验收 |
| `pptwf graft --workspaces-root <dir> --stream <kind> --deck-id <id> --source-pptx <f> --source-slide <n> --target-slide <m>` | RAW ZIP 字节级整页嫁接，拦截 `manual-locked` 与 `effect-transplant` 页（需先 `unlock`） |
| `pptwf unlock --workspaces-root <dir> --stream <kind> --deck-id <id> --slides N...` | 显式解锁 `manual-locked` / `effect-transplant` 页面并刷新 Clark 语义指纹 |
| `pptwf preflight <deck.pptx> [--max-seconds N] [--with-officecli]` | L1 静态预检（CFF `.otf`、本机与主题缺字体 `MISSING_FONT`、悬空 `spid`、双转场、Chart/OMML `!!`、语速、WCAG） |
| `pptwf qa <deck.pptx> --qa-dir <dir> [--live]` | 运行 L1/L2/L3 视觉与动态抽帧验收（输出 `l1_preflight_passed` / `live_visual_passed`） |
| `pptwf reload --workspaces-root <dir> --stream <kind> --deck-id <id> --staged <pptx>` | 安全热重载至已打开的 PowerPoint（未保存时硬阻断） |
| `pptwf rollback --workspaces-root <dir> --stream <kind> --deck-id <id>` | 从不可变快照比特级还原 `deck.pptx` 与伴生 `deck.manifest.json` |
| `pptwf distill <source.pptx> --slides 1-3 --name <name>` | 从外部 `.pptx` 逆向蒸馏最小可复用动效配方卡 |
| `pptwf style-clone <ref1.pptx> [ref2.pptx ...] --out <json>` | 1–N 参考 `.pptx` 主优先混合风格提取与冲突归因 |
| `pptwf manim-slice --bg-hex <#RRGGBB> --steps <N> --out-dir <dir>` | 渲染同底色 Manim 切片，无 `manim`/`ffmpeg` 时自动降级原生 Morph |

## 致谢上游开源项目

- `hugohe3/ppt-master` — SVG 与高质量原生 PPTX 生成引擎
- `iOfficeAI/OfficeCLI` — 轻量级原生 OOXML / 3D / Morph CLI 工具
- `HY-hue113/ppt-effects` — 开源原生 PowerPoint 动效配方库
- `sbroenne/mcp-server-powerpoint` — 可选 CLI-only 原生 SmartArt 扩展来源

## License

MIT — see `LICENSE`.
