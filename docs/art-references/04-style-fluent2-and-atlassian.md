---
title: 流派三：秩序感效率与复杂项目协作流（Microsoft Fluent 2 + Atlassian Design）
sources:
  - https://fluent2.microsoft.design/layout
  - https://fluent2.microsoft.design/typography
  - https://fluent2.microsoft.design/color
  - https://atlassian.design/foundations/spacing/
  - https://atlassian.design/foundations/grid/
  - https://atlassian.design/foundations/typography/
verified_at: 2026-12-26
---

# 流派三：秩序感效率与复杂项目协作流（Fluent 2 + Atlassian）

- **原贴定位**：效率工具、团队协作软件、几十页规模的复杂多页项目全局统一。
- **核心美学特征**：极其规整的 `4px / 8px` 节奏体系、严谨的 12 栏结构与对象对齐规则、明确的“容器对齐栅格 / 内部用间距令牌”分层职责，以及专门针对指标展示的 `Metric` 字体规范。

---

## 一、Microsoft Fluent 2 Design System（实测官方规范）

来源：[Layout](https://fluent2.microsoft.design/layout) · [Typography](https://fluent2.microsoft.design/typography) · [Color](https://fluent2.microsoft.design/color)（核验于 2026-12-26）

### 1.1 4px 基准全球间距阶梯（Global Spacing Ramp）
Fluent 2 以 **4px** 为基准（跨平台映射 iOS `pt` / Android `dp` / Web `px`），并特设 `2, 6, 10` 用于抵消图标内边距实现视觉对齐；所有间距从元素边界框（bounding box）量取：

| Token | 数值（px） | Token | 数值（px） | Token | 数值（px） |
|---|---|---|---|---|---|
| `sizeNone` | 0 | `size120` | 12 | `size320` | 32 |
| `size20` | 2 *(图标微调)* | `size160` | 16 | `size360` | 36 |
| `size40` | 4 *(基准 1×)* | `size200` | 20 | `size400` | 40 |
| `size60` | 6 *(图标微调)* | `size240` | 24 | `size480` | 48 |
| `size80` | 8 | `size280` | 28 | `size520` | 52 |
| `size100` | 10 *(图标微调)* | — | — | `size560` | 56 |

- **四层间距职责**：① Component spacing（组件内紧凑关联）；② Pattern spacing（跨页组件模式一致节奏）；③ Layout spacing（用空间牵引视线优先级）；④ Responsive spacing（按屏宽弹性缩放，同时保障触控最小目标 iOS/Web `44×44`、Android `48×48`）。
- **反教条提醒**：间距服务于视觉节奏，如果机械套用同一间距反而破坏视觉对齐（如不同宽度图标配左对齐文字），必须微调。

### 1.2 四类网格与四大对齐法则
- **网格三要素**：Columns（常见 12 栏，易做 2/3/4/6 等分）、Gutters（基准单元整数倍）、Margins（固定或百分比）；重要内容占据更大区域（Regions）。
- **4 种网格形态**：
  1. **Baseline grid（基线网格）**：密集水平参考线，让跨多栏排布的文字保持统一垂直阅读节奏。
  2. **Column grid（12 栏网格）**：通用结构化版面，支持 1/2、1/3、1/4、1/6 组合。
  3. **Manuscript grid（手稿单栏网格）**：单一大文本块 + 充足外边距，控制最佳阅读行长。
  4. **Modular grid（模块化矩阵网格）**：纵横行列交叉成等分模块矩阵，适合多维度对比卡片。
- **对齐铁律**：
  - **对象与文字混排**：图形/图标宽高往往不一致，应**图形居中对齐、文字统一左对齐**（LTR）。
  - **居中对齐克制**：居中仅用于极短聚焦文案或独立焦点元素，切忌用于长段落。
  - **右对齐慎用**：LTR 语言中仅限极短侧边注释或数字对齐，不可用于长文本块。

### 1.3 断点与 5 种自适应重组手法
- **6 档官方断点**：`small`（320–479）、`medium`（480–639）、`large`（640–1023）、`x-large`（1024–1365）、`xx-large`（1366–1919）、`xxx-large`（1920+）。
- **5 种内容重组手法**：`Reposition`（重排位置，如纵排变横排）、`Resize`（缩放尺寸与边距，如顶图满宽+下文缩进造层级）、`Reflow`（单栏折多栏）、`Show/hide`（按空间增减元信息）、`Re-architect`（折叠/分栏渐进披露）。

### 1.4 字体阶梯（Web / Windows Segoe UI）与色彩三板
- **Web 官方完整字阶（Segoe UI）**：

| 语义角色 | 字重 | 字号 / 行高 | 语义角色 | 字重 | 字号 / 行高 |
|---|---|---|---|---|---|
| Caption 2 | Regular / Semibold | `10 / 14 px` | Subtitle 1 | Semibold | `20 / 26 px` |
| Caption 1 | Regular / Semibold / Bold | `12 / 16 px` | Title 3 | Semibold | `24 / 32 px` |
| Body 1 | Regular / Semibold / Bold | `14 / 20 px` | Title 2 | Semibold | `28 / 36 px` |
| Subtitle 2 | Semibold / Bold | `16 / 22 px` | Title 1 | Semibold | `32 / 40 px` |
| Large Title | Semibold | `40 / 52 px` | Display | Semibold | `68 / 92 px` |

- **文案与无障碍**：英文坚持 **Sentence case（句首大写）**，禁用全大写（ALL CAPS）抢眼；常规文本对比度 ≥ `4.5:1`，大字（`>18.5px Bold` 或 `≥24px Regular`）≥ `3:1`。
- **三类色板纪律**：① **Neutral**（黑/白/灰铺底，用较浅中性面托举主焦点）；② **Shared & Semantic**（红=危险/黄=警告/绿=正向，**严禁将语义色拿来纯装饰**，且不能仅靠颜色传意）；③ **Brand**（仅用于主 CTA 与品牌锚点，禁止铺满大表面稀释层级）。

---

## 二、Atlassian Design System（实测官方规范）

来源：[Spacing](https://atlassian.design/foundations/spacing/) · [Grid](https://atlassian.design/foundations/grid/) · [Typography](https://atlassian.design/foundations/typography/)（核验于 2026-12-26）

### 2.1 8px 基准 `space.*` 令牌体系与三档密度用法
以 `space.100 = 8px`（`0.5rem`）为基准，后缀代表基准单位百分比（另提供 `space.negative.025`~`400` 即 `-2px`~`-32px` 负间距或 `Bleed` 原语）：

| 密度档位 | Token 范围 | 倍数 / 像素 | 典型场景（官方例证） |
|---|---|---|---|
| **Small（紧凑）** | `space.0` / `025` / `050` / `075` / `100` | `0, 2, 4, 6, 8 px` | 小图标与文字间隙、徽章/表格单元格内距、按钮组间隙、卡片内标题与说明间距 |
| **Medium（常规）** | `space.150` / `200` / `250` / `300` | `12, 16, 20, 24 px` | 大组件内边距、头像/大图标与文案间距、舒展型卡片内部项距 |
| **Large（宏布局）** | `space.400` / `500` / `600` / `800` / `1000` | `32, 40, 48, 64, 80 px` | 页面顶距与标题距、大区块/分栏间留白 |

### 2.2 五大版式指南（含“光学微调”）
1. **Group by similarity（相似性分组）**：同级列表/表格项必须等距，强化同类归属。
2. **Group by proximity（亲密性分组）**：相关性越高距离越近，无关模块显著拉远。
3. **Create order and hierarchy（尺度与留白定序）**：通过元素尺寸反差 + 周围留白差建立阅读顺序，**切忌所有元素同等视觉权重**。
4. **Introduce visual rhythm（视觉节奏）**：等距制造可预期扫描节奏，适度变化制造焦点停顿与呼吸感。
5. **Use optical adjustment（视觉光学微调）**：不同图形/字体的视觉重量不同，可在标准刻度内做微小光学补偿以达成真正视觉平衡。

### 2.3 12 栏主内容区 Grid 与三类宽幅模型
- **职责硬边界**：**只有主内容区的顶层容器**（卡片、图片、文本块、表格）对齐 12 栏栅格；容器内部元素、小按钮、图标一律用 `space.*` 令牌排版，绝不强行对齐大栅格；内容严禁溢出进 Gutter 或 Margin。
- **桌面断点默认参数（`m/l/xl`: 1024px+）**：`12 栏` · `Gutter = space.200 (16px)` · `Margin = space.400 (32px)`。
- **三类容器宽度策略**：
  - **Fixed-wide（默认，最大 `1296px` 含边距）**：结构化仪表盘、目录、多模块对比页。
  - **Fixed-narrow（最大 `864px` 含边距）**：长文阅读、核心论证段，防止单行过长降低可读性。
  - **Fluid（无上限）**：看板、宽幅流程图、白板架构图。

### 2.4 Typography（含专属 `Metric` 数据指标字阶）
Atlassian 使用 `Atlassian Sans / Mono`（基于 `1rem = 16px`），除常规 7 阶 Heading（`12–32px Bold`）与 3 阶 Body（`16/24px`、`14/20px`、`12/16px`）外，特别独立出**指标大字与代码字阶**：
- **Metric 指标专用字阶**：`metric.large`（`28/32px Bold`）、`metric.medium`（`24/28px Bold`）、`metric.small`（`16/20px Bold`），专用于 KPI 与核心数据高亮。
- **标题不跳级原则**：单页唯一 `H1`，标题层级顺次递减不跳级，降低认知负担。
- **段落间距明确化**：Body L / M / S 对应段距 `16px / 12px / 8px`。

---

## 三、PPT 16:9 工作流迁移映射

> **PPT 16:9 工作流迁移映射（推导，非原贴/原文档原文）**

本流派最适合 **企业级技术方案汇报、产品评审、多团队项目路线图、几十页规模的标准化商业 Deck**：

| 维度 | 16:9 效率/协作方案页推荐落盘 | 依据来源 |
|---|---|---|
| **两层排版职责** | 顶层卡片/图表/路线图模块严格吸附 **12 栏网格**（支持 2/3/4/6 等分及 Modular 矩阵）；卡片内部元素全由 `4px/8px` 离散间距令牌驱动，严禁侵入栏沟 | Atlassian 顶层对齐栅格原则 + Fluent 12 栏/Modular 网格 |
| **三类画布版心** | 常规方案页采用宽版心（~85–90% 宽，类 `Fixed-wide`）；核心论点/金句长文页收窄至 ~60% 居中（类 `Fixed-narrow` 防行过长）；全景架构/甘特图用满版（类 `Fluid`） | Atlassian Fixed-wide / Fixed-narrow / Fluid |
| **图文混排与指标** | 图标/徽章列居中对齐 + 说明文字统一左对齐；KPI/里程碑大数字启用独立 `Metric` 粗体字阶并配轻度语义色（红/黄/绿仅标风险/预警/完成） | Fluent 对象对齐法 + Atlassian Metric + Fluent Semantic 纪律 |
| **全局一致性** | 几十页 Deck 冻结单一 `space.*` 刻度（如卡片内距恒为 `20–24px`，模块间恒为 `24–32px`），由光学微调修正圆/三角图标偏移 | Atlassian 全局一致性与光学微调原则 |
