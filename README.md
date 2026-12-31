# ppt-workflow (`pptwf`) v3

Pure-Python native PowerPoint + open-source motion arsenal workflow.  
**单一真源（`deck.pptx` + `deck.manifest.json`）· 零 Node/TS 画布 · 零假 `DeckIR` · 零常驻 PPT MCP。**

## 核心定位：4-Stage 单向原生兵器库

1. **Stage 1 — 设计与排版（`ppt-master`）**：SVG/数据图表到原生 `.pptx` 骨架与多参考风格混合（`style-clone`）。
2. **Stage 2 — 整页动效移植（纯 `lxml` OPC）**：无损移植 `<p:timing>`、`<p:transition>`、字体与媒体，自动保护手改页（RAW ZIP 字节直拷）与 `<a:spLocks>` 页内锁。
3. **Stage 3 — 原生 3D / Morph / Zoom（`OfficeCLI`）**：`.glb` 3D `!!wf3d_`、Slide Zoom、图表 `chartBuild=series` 与按需 7 项原生 SmartArt 白名单。
4. **Stage 4 — 真机视觉验收与安全热重载（Windows COM）**：L1 静态预检 + L2 1920×1080 逐页 PNG + L3 零 `ffmpeg` 切片 `CreateVideo` 审帧 + `DirtyUserSessionError` 写保护热重载。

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

- `pptwf setup --with-effects` 依据 `sidecar.lock.json` 按当前 OS/CPU 架构自动下载并校验 `OfficeCLI` SHA-256（Linux/macOS 自动赋执行权限）、按锁版本浅克隆 `hugohe3/ppt-master` 至外置引擎目录，并拉取 `HY-hue113/ppt-effects` 的 `effects/` 配方目录（刻意移除副本顶层 `SKILL.md` 以防污染 Agent 上下文）。
- `pptwf setup --check-only` 为纯只读环境体检，输出结构化 JSON 诊断（非 Windows 平台明确提示 `NON_WINDOWS_OFFLINE_ONLY`；`pptwf qa --live` 在非 Windows 上返回退出码 `2` 以避免 CI 假绿）。
- **环境建议**：推荐在独立虚拟环境（`venv` / `conda`）中执行 `pip install -e .`，避免与宿主科研环境的依赖版本互相影响；仓库中的 `verify.mjs` 仅为开发测试调度垫片，运行 `pptwf` 无需 Node.js（也可直接跑 `python -m unittest discover -s tests`）。

## 挂接 AI Agent（Claude Code / Codex / Cursor / Antigravity 及各类本地 Agent）

执行 `pip install -e .` 后，任意目录均可直接运行 `pptwf`。将仓库根目录的 **`SKILL.md`**（≤45 行，<2K tokens）挂接为 Agent 技能入口即可：

- **通用 Skills 挂载**：将本仓库或 `SKILL.md` 挂入所用 Agent 的 Skills 目录，首轮仅加载精简入口并按需读取 `docs/art-references/` 与 `docs/rules/sci-diagram-card.md`。
- **CLI 驱动**：任意支持本地终端的 Coding Agent 通过全局 `pptwf` 命令驱动完整 4-Stage 流水线，零常驻 MCP 进程。

## 11 条 CLI 命令速查表

| 命令 | 用途 |
| --- | --- |
| `pptwf setup [--check-only] [--with-effects]` | 一键安装并校验外置引擎，或执行只读环境体检 |
| `pptwf ingest <files...>` | 盘点输入素材并计算纯矢量 / 摄影路由策略 |
| `pptwf build --workspaces-root <dir> --stream <kind> --deck-id <id>` | 在暂存文件上执行单向 4-Stage 构建与验收 |
| `pptwf graft --workspaces-root <dir> --stream <kind> --deck-id <id> --source-pptx <f> --source-slide <n> --target-slide <m>` | RAW ZIP 字节级单页嫁接，自动保护 `manual-locked` 手改页 |
| `pptwf preflight <deck.pptx> [--max-seconds N] [--with-officecli]` | L1 静态预检（CFF `.otf`、悬空 `spid`、双转场、Chart/OMML `!!`、语速、WCAG） |
| `pptwf qa <deck.pptx> --qa-dir <dir> [--live]` | 运行 L1/L2/L3 视觉与动态抽帧验收 |
| `pptwf reload --workspaces-root <dir> --stream <kind> --deck-id <id> --staged <pptx>` | 安全热重载至已打开的 PowerPoint（未保存时硬阻断） |
| `pptwf rollback --workspaces-root <dir> --stream <kind> --deck-id <id>` | 从不可变快照 `<0.2s` 比特级还原 `deck.pptx` |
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
