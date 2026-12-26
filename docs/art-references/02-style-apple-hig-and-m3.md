---
title: 流派一：消费级极简与自适应叙事流（Apple HIG + Google Material Design 3）
sources:
  - https://developer.apple.com/design/human-interface-guidelines/layout
  - https://developer.apple.com/design/human-interface-guidelines/typography
  - https://developer.apple.com/design/human-interface-guidelines/color
  - https://m3.material.io/foundations/layout/canonical-examples/overview
verified_at: 2026-12-26
---

# 流派一：消费级极简与自适应叙事流（Apple HIG + M3）

- **原贴定位**：个人网站、移动端应用。
- **核心美学特征**：内容绝对优先、强安全区与呼吸留白、清晰的阅读流层级、平滑的多栏自适应与语义化色彩/字阶角色。

---

## 一、Apple Human Interface Guidelines（实测官方规范）

来源：[Layout](https://developer.apple.com/design/human-interface-guidelines/layout) · [Typography](https://developer.apple.com/design/human-interface-guidelines/typography) · [Color](https://developer.apple.com/design/human-interface-guidelines/color)（核验于 2026-12-26，含 2025–2026 Liquid Glass 更新）

### 1.1 视觉层级五大准则
1. **按重要度顺应阅读序**：沿从上到下、从起始侧到结束侧（LTR 为左上→右下）排布核心信息，最重要内容置顶且居首。
2. **对齐助扫读，缩进表从属**：对齐元素被感知为同级关联；刻意缩进明确传达父子从属层级。
3. **用负空间与容器分组**：优先利用留白（negative space）、容器形状或克制的分隔线区分相关性。
4. **渐进披露（Progressive Disclosure）**：单屏信息与选项过多会显著降低检索效率，次要细节折叠或拆入后续视图。
5. **控件与内容分层**：利用材质（如 Liquid Glass）与边缘浮起效果区分控制层与内容层；全屏背景视觉素材应延展至边距之下，避免生硬截断或破坏原始宽高比（不可拉伸变形，应等比铺满）。

### 1.2 安全区（Safe Areas）与大屏/远距参考值
- **Layout Guides & Safe Areas**：通过统一布局参考线约束页边距与最佳文本行宽；避开边缘遮挡区（macOS 特别提醒**避免在窗口最底部放置关键信息**，以防被屏幕底部裁切）。
- **tvOS 16:9 远距大屏安全区（官方硬值）**：主内容区距顶部/底部内缩 **`60 pt`**，距左右两侧内缩 **`80 pt`**，防止大屏/投影过扫描裁切。
- **网格节奏**：网格间距必须前后一致，否则丧失网格扫读优势；带标题的行需在“上一行底部↔标题中心”及“标题底部↔本行内容顶部”留足额外垂直间距。
- **视觉聚焦余量**：高密度并排元素或交互控件需预留足够间隔（visionOS 控件中心距建议 ≥ `60 pt`；tvOS 聚焦放大时不得遮挡邻近信息）。

### 1.3 字体规范与大屏字阶实测数据
- **克制原则**：即使高度定制界面也要**最小化字体家族数量**；避免在正文与小字号使用 `Ultralight / Thin / Light` 等极细字重，优先 `Regular / Medium / Semibold / Bold`。
- **行距控制**：宽栏或长段落适当放宽行距（loose leading）；3 行及以上的文本即使高度受限也**避免使用紧凑行距（tight leading）**。
- **各平台默认与最小字号（官方表）**：

| 平台 | 默认字号 | 最小字号 | 典型观看场景 |
|---|---|---|---|
| macOS | 13 pt | 10 pt | 桌面近距 |
| iOS / iPadOS | 17 pt | 11 pt | 手持中近距 |
| **tvOS（大屏远距参考）** | **29 pt** | **23 pt** | **客厅/大屏远距观看** |

- **tvOS 官方内置大屏字阶（@1x 72ppi / 16:9 远距演示极高参考价值）**：

| Text Style | 字重 | 字号 | 行距（Leading） | 强调字重 |
|---|---|---|---|---|
| Title 1 | Medium | 76 pt | 96 pt | Bold |
| Title 2 | Medium | 57 pt | 66 pt | Bold |
| Title 3 | Medium | 48 pt | 56 pt | Bold |
| Headline | Medium | 38 pt | 46 pt | Bold |
| Subtitle 1 | Regular | 38 pt | 46 pt | Medium |
| Callout | Medium | 31 pt | 38 pt | Bold |
| Body | Medium | 29 pt | 36 pt | Bold |
| Caption 1 | Medium | 25 pt | 32 pt | Bold |
| Caption 2 | Medium | 23 pt | 30 pt | Bold |

### 1.4 色彩与无障碍规范
- **语义唯一性**：不要用同一种颜色表达两种不同含义；品牌强调色仅用于关键焦点，避免铺满多个控件或大面积背景导致视觉淹没。
- **不依赖单一颜色传意**：表达状态或分类时必须同时搭配文字标签、图标形状或视觉缩放。
- **三层背景层级（iOS 系统语义）**：`Primary`（整体画布背景）→ `Secondary`（页面内分组容器）→ `Tertiary`（二级容器内的嵌套元素）；前景文字分层为 `Label` → `Secondary` → `Tertiary` → `Quaternary`。
- **环境光适配**：明亮环境下颜色显得更暗更灰，暗室（如关灯放映厅）下高饱和亮色会显得刺眼——在全暗沉浸场景中需平衡整体亮度，避免纯黑背景上出现极亮刺眼/闪烁元素。

---

## 二、Google Material Design 3（实测官方规范）

来源：[Canonical Examples Overview](https://m3.material.io/foundations/layout/canonical-examples/overview) 及 M3 Layout / Typography / Color 官方文档（经 2026-12-26 检索核验）

### 2.1 窗口尺寸分级（Window Size Classes / Breakpoints）与基准刻度
M3 以 **8dp** 为基础间距步进（`space100 = 8dp`），按可用宽度定义 5 档断点：

| 断点等级 | 宽度范围 | 典型外边距（Margin） | 推荐面板形态 |
|---|---|---|---|
| Compact | `< 600 dp` | 16 dp | 单面板（Single-pane） |
| Medium | `600–839 dp` | 24 dp | 单面板或过渡双面板 |
| Expanded | `840–1199 dp` | **24 dp** | **双面板（Pane 间距 24 dp）** |
| Large | `1200–1599 dp` | **24 dp** | 多面板（固定辅助栏推荐 **412 dp**） |
| Extra-large | `1600 dp+` | **24 dp** | 超宽多面板（固定栏基准 **360 dp / 412 dp**） |

### 2.2 三大规范布局（Canonical Layouts）
1. **List-detail（主从列表-详情布局）**：左侧目录/索引列表 + 右侧当前焦点详情，用于**父子层级**内容（宽屏下双栏并排，中间以 `24 dp` Spacer 分隔）。
2. **Supporting pane（主区 + 辅助面板布局）**：主焦点内容区占据最大面积，辅以侧边固定宽度（`360 dp` 或 `412 dp`）的相关补充信息区（如注释、数据来源、核心结论提要），用于**并列补充**而非父子关系。
3. **Feed（流式网格卡片布局）**：由多列等宽/可配卡片组成（宽屏 2–4+ 列），适合快速扫读多组并列案例、成果展示或图库。

### 2.3 五大语义字阶角色（Type Scale Roles）
每类提供 `Large / Medium / Small` 三档（并支持 Baseline 与 Emphasized 变体）：
- **Display**：全屏最大字号，仅用于极短高冲击标题或核心大数字。
- **Headline**：高强调章节标题，标记主内容分区。
- **Title**：中等强调，用于卡片标题、二级副标题。
- **Body**：连续正文、说明段落与列表主体。
- **Label**：极小功能性标签（按钮、图注、角标、表头）。

### 2.4 语义色彩角色（Color Roles）与色调表面层级
- **成对绑定保对比**：`Primary` 必配 `On Primary`，`Primary Container`（柔和强调容器）必配 `On Primary Container`，`Surface` 必配 `On Surface`。
- **色调层级替代厚重阴影**：M3 倾向通过 `Surface` 的细微明度/色调阶梯区分叠加卡片层级，而非堆叠脏重的投影。

---

## 三、PPT 16:9 工作流迁移映射

> **PPT 16:9 工作流迁移映射（推导，非原贴/原文档原文）**

本流派最适合 **发布会 Keynote、项目立项愿景页、章节过渡页、故事叙事型演示**：

| 维度 | 16:9 画布（1920×1080px / 13.333×7.5in）推荐落盘 | 依据来源 |
|---|---|---|
| **页边距安全区** | 左右 `80–120px`（`≥4%` 宽），上下 `60–80px`，底部避免放核心结论文字 | Apple tvOS 60/80pt 安全区 + macOS 避底原则 |
| **版式母版库** | 优先提供 4 类页面骨架：① 单焦点大字/大图封面；② M3 `List-detail`（左 30% 纲要 + 右 70% 聚焦）；③ M3 `Supporting pane`（左 68% 主视觉/图表 + 右 28% 结论注释，栏沟 ≥ `24–32px`）；④ M3 `Feed`（2×2 或 3 列卡片展陈） | M3 Canonical Layouts |
| **大屏字阶基线** | 1080p 画布下参考 Apple tvOS 远距可读性：主标题 `48–76px`、节标题 `32–44px`、正文 `24–28px`（底线 ≥ `20px`）、图注 `16–18px`；禁止极细字重 | Apple tvOS Typography |
| **表面与色彩** | 90% 中性 Surface 分层（主画布→次级卡片→嵌套层），仅用 1 个 Primary 品牌色聚焦单一核心观点或关键数字 | Apple 语义色克制 + M3 Tonal Surface |
