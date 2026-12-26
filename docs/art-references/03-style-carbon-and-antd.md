---
title: 流派二：高密度信息与数据看板流（IBM Carbon + Ant Design）
sources:
  - https://carbondesignsystem.com/building-blocks/foundations/spacing/overview
  - https://carbondesignsystem.com/building-blocks/foundations/2x-grid/overview
  - https://carbondesignsystem.com/building-blocks/foundations/typography/overview
  - https://carbondesignsystem.com/building-blocks/foundations/color/overview
  - https://ant.design/docs/spec/layout/
  - https://ant.design/docs/spec/colors/
  - https://ant.design/docs/spec/font/
verified_at: 2026-12-26
---

# 流派二：高密度信息与数据看板流（IBM Carbon + Ant Design）

- **原贴定位**：SaaS 产品、数据看板、信息密集型企业级应用。
- **本项目 Phase 1 核心价值**：高度契合**高密度科研汇报、竞赛答辩、实验对比与复杂系统架构 PPT**——在单页承载高信息量时依然保持精密的秩序感与阅读喘息空间。

---

## 一、IBM Carbon Design System（实测官方规范）

来源：[Spacing](https://carbondesignsystem.com/building-blocks/foundations/spacing/overview) · [2x Grid](https://carbondesignsystem.com/building-blocks/foundations/2x-grid/overview) · [Typography](https://carbondesignsystem.com/building-blocks/foundations/typography/overview) · [Color](https://carbondesignsystem.com/building-blocks/foundations/color/overview)（核验于 2026-12-26）

### 1.1 完整 13 级 Spacing Scale（2px–160px）
Carbon 间距以 2/4/8 倍数构筑，同时服务组件内部微距与宏观版面密度控制：

| Token | rem | px | 典型应用定位 |
|---|---|---|---|
| `$spacing-01` | 0.125 | 2 | 极细微视觉对齐补差 |
| `$spacing-02` | 0.25 | 4 | 图标与标签、紧凑元素内距 |
| `$spacing-03` | 0.5 | 8 | 1× Mini Unit，组件内标准间隙 |
| `$spacing-04` | 0.75 | 12 | 紧凑列表/标签组间距 |
| `$spacing-05` | 1 | 16 | 标准组件 Padding / 常规元素间距 |
| `$spacing-06` | 1.5 | 24 | 区块内子模块间距 |
| `$spacing-07` | 2 | 32 | 标准 Gutter（16+16） / 区块间距 |
| `$spacing-08` | 2.5 | 40 | 章节呼吸间距 |
| `$spacing-09` | 3 | 48 | 大区块分隔留白 |
| `$spacing-10` | 4 | 64 | 主标题区/模块级留白 |
| `$spacing-11` | 5 | 80 | 宽屏宏布局留白 |
| `$spacing-12` | 6 | 96 | 展示级大幅留白 |
| `$spacing-13` | 10 | 160 | 超大展示区上下呼吸留白 |

- **非 Token 补充手法**：`center`（水平居中）、`auto`（非对称弹性填充）、`gutter`（栅格栏沟）；推荐用 **Stack 容器**管理同组等距，由父容器而非子元素掌控外边距。
- **高密度页面的核心留白哲学（官方原文要点）**：
  - **用空间代替分割线**：利用间距亲疏直接划分信息组，避免滥用线条和框线。
  - **用留白建立权重**：周围留白越大的元素视觉权重越高；紧密挤在一起的元素易被整体略过。
  - **局部可高密，整页不可拥挤**（*Sections of a UI are allowed to be dense, but the whole page should not be crowded*）：必须保留让眼睛休息的留白区。

### 1.2 2x Grid 栅格体系与黄金比例约束
- **基础单元（Mini Unit）**：`8px × 8px` 正方形；网格按 2 的倍乘/二等分组织。
- **5 档官方断点与栏数**：

| Breakpoint | 宽度（px） | 栏数（Columns） | 栏宽占比 | Padding | 外边距（Margin） |
|---|---|---|---|---|---|
| Small | 320 | 4 | 25% | 16 px | 0 |
| Medium | 672 | 8 | 12.5% | 16 px | 16 px |
| Large | 1056 | 16 | 6.25% | 16 px | 16 px |
| X-Large | 1312 | 16 | 6.25% | 16 px | 16 px |
| Max | 1584 | 16 | 6.25% | 16 px | 24 px |

- **盒内文本铁律**：文本必须紧贴盒内 `16px` Padding 边缘对齐（*Always place type against the padding; never place type on the padding*）。
- **栏沟（Gutter）策略**：信息紧密关联时可用**无沟贴合（Gutterless）**（仅靠 16px 内边距形成 32px 视觉间隙）；需明确隔离时启用 `32px` Gutter。
- **关键线（Key lines）**：整页必须存在清晰可见的水平与垂直对齐关键线，让视线沿直线扫读。
- **推荐容器长宽比**：`1:1`、`2:1`、`2:3`、`3:2`、`4:3`、`16:9`（按栏宽倍数构造图文卡片高度）。

### 1.3 双字阶字体策略（Productive vs Expressive）
- **字体族**：开源 `IBM Plex`（Sans / Serif / Mono）。
- **两套字阶模式**：
  - **Productive（`-01`）**：更紧凑，适合产品/数据表/密集参数区，保持任务专注，标题固定字号。
  - **Expressive（`-02`）**：字号与反差更大，适合叙事/章节/展示页。
- **官方阶梯公式**（`y₀ = 12px`，`Xₙ = Xₙ₋₁ + {INT[(n-2)/4] + 1} × 2`）：
  `12, 14, 16, 18, 20, 24, 28, 32, 36, 42, 48, 54, 60, 68, 76, 84, 92 px`。
- **字重克制**：仅推荐 `Light (300)`、`Regular (400)`、`Semibold (600)`；Semibold 仅用于节标题，不可用于长段正文。

### 1.4 色彩分层模型（Layering Model）与对比度硬门禁
- **4 套官方基础主题画布**：亮色 `White (#ffffff)`、`Gray 10 (#f4f4f4)`；暗色 `Gray 90 (#262626)`、`Gray 100 (#161616)`。
- **表面堆叠铁律**：
  - **亮色主题**：`White ↔ Gray 10` 逐层交替，**避免滥用灰中调（midtones）**；正文/图标落在 `Gray 100–60`。
  - **暗色主题**：每叠加一层**亮一阶**（如 `Gray 100 → Gray 90 → Gray 80 → Gray 70`），禁止组件比底色更暗；正文/图标落在 `White–Gray 50`。
- **强调色纪律**：中性灰主导结构，IBM Core Blue 作为唯一主行动/焦点强调色，状态警示色克制使用。
- **WCAG 对比度门禁（官方实测表）**：
  - 小字（`< 24px`）：必须 ≥ **`4.5:1`**（Carbon 色阶需跨 4–6 阶，如 White 配 Gray 60–Black，Gray 100 配 Gray 50–White）。
  - 大字（`≥ 24px`）及数据可视化图形：必须 ≥ **`3:1`**（至少跨 3–5 阶）。

---

## 二、Ant Design（实测官方规范）

来源：[Layout](https://ant.design/docs/spec/layout/)（`layout.md`） · [Colors](https://ant.design/docs/spec/colors/) · [Font](https://ant.design/docs/spec/font/)（核验于 2026-12-26）

### 2.1 24 栏栅格与理性秩序
- **设计哲学**：受柯布西耶建筑秩序启发，以“秩序之美”构建动态空间。
- **统一画板与基准**：默认画板宽 `1440px`（覆盖 1920/1440/1366/1280 主流屏），网格基准单位 **`8px`**（契合偶数原则）。
- **两种核心骨架**：① **左右布局**（左侧导航/纲要固定，右侧工作区伸缩）；② **上下布局**（两侧定最小留白，中间主区居中，如 1440 画板内 `1168px` 内容区均分 24 栏）。
- **24 栏栅格运作机制**：容器伸缩时**栏沟（Gutter）恒定固定，栏宽（Column）弹性变化**。24 可同时被 `2, 3, 4, 6, 8, 12` 整除，适合复杂非对称数据看板（如视频演示的 `9+8+7`、`11+7+6`、`6+12+6`）。
- **设计-工程交付 4 铁律**：① 明确动态区域；② 尽量全部使用**偶数**；③ 交付关键数值（Gutter、Column）；④ **永远用起止栏号定义区块**（如 `col 1–8`、`col 9–24`）。

### 2.2 色彩体系与企业级克制原则
- **HSB 色彩模型与 120 色盘**：12 个自然主色（Dust Red / Volcano / Sunset Orange / Lime / Calendula Gold / Sunrise Yellow / Polar Green / Cyan / Daybreak Blue / Geek Blue / Golden Purple / French Magenta）各衍生 10 阶（`0–9` / `1–10`），**推荐取第 6 阶作为主品牌色**（AntD 主蓝 `#1677ff`）。
- **透明度中性色板（官方实测 Hex）**：

| 语义角色 | 亮色模式（白底/浅灰底） | 暗色模式（深底） |
|---|---|---|
| Heading / 正文 | `#000000E0`（88% 黑） | `#FFFFFFD9`（85% 白） |
| Secondary 次要文本 | `#000000A6`（65% 黑） | `#FFFFFFA6`（65% 白） |
| Disabled 弱化文本 | `#00000040`（25% 黑） | `#FFFFFF40`（25% 白） |
| Default Border | `#D9D9D9` | `#424242` |
| Separator 分割线 | `#0505050F` | `#FDFDFD1F` |
| Layout Background | `#F5F5F5` | `#000000` |

- **克制原则**：企业级页面中用色严格服务于**信息传递、引导与状态反馈**，避免无意义装饰色干扰效率。

### 2.3 字体阶梯与数据表格规范
- **基准与字阶克制**：Web 基准 `14px / 行高 22px`；虽有五声音阶 10 阶字表，但官方明确建议**单一系统内字阶种类控制在 3–5 种**，保持克制。
- **字重**：绝大多数场景仅用 `Regular (400)` 与 `Medium (500)`，英文加粗可用 `Semibold (600)`。
- **数据等宽对齐**：所有纵向比较的数字（表格、实验指标、KPI）强烈建议启用 **`tabular-nums`（等宽数字）**，避免数字列参差错位。
- **高对比度追求**：正文与标题推荐满足 WCAG AAA 级 `7:1` 高可读对比度。

---

## 三、PPT 16:9 工作流迁移映射

> **PPT 16:9 工作流迁移映射（推导，非原贴/原文档原文）**

本流派是 **科研论文答辩、挑战杯/互联网+ 竞赛、工程架构与实验数据汇报** 的首选模板基座：

| 维度 | 16:9 科研/竞赛高密度页推荐落盘 | 依据来源 |
|---|---|---|
| **栅格骨架** | 逻辑层采用 **24 栏（AntD）或 16 栏（Carbon）**，区块坐标一律用 `(startCol, spanCols)` 定义，强制偶数像素与对齐关键线（Key lines） | AntD 24 栏 4 铁律 + Carbon Key lines |
| **高密与留白平衡** | 单页允许 1 个核心高密度图表/指标表区（用 `$spacing-03/04` 8–12px 紧凑排布），但模块外侧必须给 `$spacing-07/09`（32–48px）留白喘息；用白/浅灰层交替替代粗黑边框 | Carbon 局部高密原则 + Layering Model |
| **配色纪律** | 画布用 `#FFFFFF` / `#F4F4F4`（或暗色 `#161616` / `#262626`），正文用 `#000000E0` / `#000000A6` 阶梯，全套 Deck 仅设 1 个科研主色（如 `#1677FF` / IBM Blue 60）+ 语义红绿用于实验优劣对比 | Carbon 4 主题 + AntD 中性色板 |
| **字阶与数字** | 整套 PPT 严控 **4 档字阶**（页标题 / 卡片标题 / 正文 / 脚注），指标数字与实验消融表强制等宽数字对齐，确保小字对比度 ≥ 4.5:1（推荐 7:1） | AntD 3–5 阶克制律 + `tabular-nums` + WCAG |
