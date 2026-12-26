---
title: 跨流派视觉维度统一对照表与 AI PPT 校验规则
sources:
  - https://x.com/Jackmudr/status/2136139188940710142
  - https://developer.apple.com/design/human-interface-guidelines/layout
  - https://m3.material.io/foundations/layout/canonical-examples/overview
  - https://fluent2.microsoft.design/layout
  - https://carbondesignsystem.com/building-blocks/foundations/spacing/overview
  - https://atlassian.design/foundations/spacing/
  - https://ant.design/docs/spec/layout/
verified_at: 2026-12-26
---

# 跨流派视觉维度统一对照表与 AI 校验基线

本文件将原贴集成的 6 套大厂官方设计规范按**栅格、间距、字阶、色彩对比度、对齐与留白**五大视觉维度做横向对齐，并提炼可供 AI PPT 生成器与视觉校验器直接消费的硬约束规则。

---

## 一、六大设计体系核心视觉参数横向总表（实测汇总）

| 视觉维度 | Apple HIG | Google M3 | Microsoft Fluent 2 | IBM Carbon | Atlassian Design | Ant Design |
|---|---|---|---|---|---|---|
| **基础步进单位** | 平台自适应 pt（tvOS 安全区 60/80pt） | **8 dp**（`space100`） | **4 px**（含 2/6/10 图标修正） | **8 px**（Mini Unit，间距含 2/4） | **8 px**（`space.100`，含 2/4/6） | **8 px**（全偶数原则） |
| **主力大屏栅格** | Layout Guides + Size Classes | 规范多面板（24dp Margin/Spacer；固定栏 360/412dp） | **12 栏**（+ Baseline / Manuscript / Modular） | **16 栏**（2x Grid；Padding 16px，Gutter 0 或 32px） | **12 栏**（Gutter 16px，Margin 32px；Fixed-wide 1296 / narrow 864） | **24 栏**（1440 画板 1168 内容区；定 Gutter 弹 Column） |
| **间距范围** | 上下文语义留白（visionOS 控件中心距 ≥60pt） | 8dp 阶梯 + 16/24dp 窗口边距 | `0–56 px`（17 级 `sizeNone`–`size560`） | `2–160 px`（13 级 `$spacing-01`–`$spacing-13`） | `0–80 px`（14 级 `space.0`–`1000` + 负值） | 8 倍数常用尺度双数组 |
| **字体与阶梯特点** | SF / NY；tvOS 大屏 23–76pt；禁极细字重 | 5 语义角色（Display/Headline/Title/Body/Label）×3 档 | Segoe UI；Web 10–68px；禁全大写 | IBM Plex；Productive `-01` / Expressive `-02`；12–92px 公式阶梯 | Atlassian Sans/Mono；Heading 7 阶 + 专属 **Metric 3 阶** | 系统无衬线；基准 14/22px；**严控 3–5 阶** + `tabular-nums` |
| **色彩与表面层级** | 3 级动态背景（Primary/Secondary/Tertiary）+ Liquid Glass | Tonal Surface 色调阶梯 + 成对 `Role / On Role` | Neutral 托底 + Brand 克制 + Semantic 禁装饰 | 4 主题（White/Gray10/90/100）；亮交替/暗递增 | 语义 Token + 暗亮自适应 | HSB 120 色盘（取第 6 阶主色）；透明度中性灰 |
| **无障碍对比度** | 适配高对比模式；禁单靠颜色传意 | Role 配对自动保对比 | 正文 ≥ `4.5:1`；大字 ≥ `3:1` | 小字 `<24px` ≥ `4.5:1`；大字/图表 ≥ `3:1` | 语义 Token 合规 | 正文/标题推荐 WCAG AAA `7:1` |

---

## 二、六厂间距刻度横向对齐映射表（实测 Token 对照）

统一将各家原生 Token 映射到绝对像素步进，便于跨流派复用布局引擎而绝不混用刻度：

| 像素（px） | Fluent 2 | IBM Carbon | Atlassian | M3 / AntD 基准倍数 | 典型语义角色 |
|---|---|---|---|---|---|
| `2` | `size20` | `$spacing-01` | `space.025` | 0.25× | 极细图标光学补偿 |
| `4` | `size40` | `$spacing-02` | `space.050` | 0.5× | 紧凑标签/徽章内距 |
| `8` | `size80` | `$spacing-03` | `space.100` | **1×** | 图标与文案间隙、紧凑列表行距 |
| `12` | `size120` | `$spacing-04` | `space.150` | 1.5× | 表单/卡片内次级项距 |
| `16` | `size160` | `$spacing-05` | `space.200` | **2×** | 标准盒内 Padding、桌面栏沟（Atlassian） |
| `24` | `size240` | `$spacing-06` | `space.300` | **3×** | M3 大屏 Margin/Spacer、卡片间常规距 |
| `32` | `size320` | `$spacing-07` | `space.400` | **4×** | Carbon 栏沟、Atlassian 桌面 Margin、大块间距 |
| `40` | `size400` | `$spacing-08` | `space.500` | 5× | 标题区与正文区间隔 |
| `48` | `size480` | `$spacing-09` | `space.600` | 6× | 章节级留白、宽距分块 |
| `64` | — | `$spacing-10` | `space.800` | 8× | 页级宏留白（近似 Apple tvOS 顶底 60pt） |
| `80` | — | `$spacing-11` | `space.1000` | 10× | 宽屏左右大边距（匹配 Apple tvOS 左右 80pt） |

---

## 三、跨六大体系共识：反“AI 廉价塑料感”的 7 条硬校验规则

综合 6 家官方规范的共同底线，提炼为可直接嵌入 AI PPT 生成 Prompt 与渲染后 Lint 检查的 7 条可执行约束：

1. **【体系单一约束】** 单份 Deck / 单个“流”只锁定 1 套主规范（最多 1 套互补辅规范），统一全套间距、圆角、字号与色板 Token，严禁在单页中混用两套间距基准（原贴核心纪律）。
2. **【离散刻度与偶数律】** 所有坐标、边距、栏沟、Padding 必须落在选定体系的离散步进（`4px` 或 `8px` 倍数，如 `8/16/24/32/48/64/80`）上，禁止出现 `13px / 27px / 35px` 等随意值（AntD / Fluent / Carbon / Atlassian 共识）。
3. **【对齐关键线与顶层吸栅】** 每页至少形成清晰的垂直与水平对齐关键线（Key lines）；顶层模块按起止栏号吸附主栅格（12/16/24 栏），严禁跨入栏沟或突破安全边距（Carbon / Atlassian / AntD 共识）。
4. **【留白造层级，拒绝滥用分割线】** 优先通过间距差（组内 `8–16px` vs 组间 `24–48px`）与极浅表面色差（如 `#FFFFFF ↔ #F4F4F4`）划分区块，减少无意义的粗边框和分割线；局部数据区可高密，整页必须留出视觉喘息区（Apple / Fluent / Carbon / Atlassian 共识）。
5. **【字阶克制与数字对齐】** 单份 PPT 全套字阶控制在 **3–5 档**，字重以 Regular/Medium/Semibold（或 Bold 标题）为主，禁用极细字重与全大写英文长句；纵向数值表与指标卡强制等宽数字（`tabular-nums`）与左对齐正文（Apple / Fluent / Carbon / AntD 共识）。
6. **【色板克制与语义不滥用】** 85%–90% 画面由中性 Surface/Text 层级构成，仅留 1 个主品牌强调色聚焦关键结论；红/黄/绿语义色只表状态或数据正负，严禁当纯装饰色，且绝不能仅靠颜色传递唯一差异（六厂一致）。
7. **【无障碍对比度硬门禁】** 常规正文与注释文字对背景对比度必须 ≥ **`4.5:1`**（高密度科研页建议趋近 AntD AAA `7:1`），大号标题（`≥24px`）与核心图表元素对比度 ≥ **`3:1`**（Carbon / Fluent / AntD 共识）。

---

## 四、16:9 幻灯片通用 Design Token 参考基线

> **PPT 16:9 工作流迁移映射（推导，非原贴/原文档原文）**

以标准 16:9 宽屏画布（`1920 × 1080 px` 逻辑像素，对应 PowerPoint `13.333 × 7.5 in` / `960 × 540 pt`）为例，不同“流”推荐采用的起点参数：

| Token 类别 | 极简叙事流（Apple + M3） | 高密度科研/竞赛流（Carbon + AntD） | 效率方案协作流（Fluent 2 + Atlassian） |
|---|---|---|---|
| **逻辑画布 / 安全边距** | `1920×1080`；左右 `96–120px`、上下 `72–80px` | `1920×1080`；左右 `64–80px`、上下 `56–64px` | `1920×1080`；左右 `80px`、上下 `64px` |
| **主栅格 / 栏沟** | 2–3 面板规范布局；Spacer `32–40px` | **24 栏**（或 16 栏）；Gutter `16–24px` | **12 栏**（含宽/窄版心切换）；Gutter `24px` |
| **卡片内距 / 组间距** | Padding `32px`；模块间 `40–48px` | Padding `16–24px`；模块间 `24–32px` | Padding `20–24px`；模块间 `24–32px` |
| **建议字阶（1080p px ≈ 2×pt）** | 标题 `56–72` / 副题 `32` / 正文 `26–28` / 注 `18` | 页题 `40–44` / 节题 `26–28` / 正文 `20–22` / 表注 `16` | 页题 `44–48` / 指标 `48–56` / 节题 `26` / 正文 `20–22` / 注 `16` |
| **主画布与次层表面（亮色）** | `#FFFFFF` + 轻透分层 / M3 Tonal Surface | `#FFFFFF` ↔ `#F4F4F4`（交替） | `#FFFFFF` + `#F5F5F5` 中性面 |
| **主画布与次层表面（暗色）** | 深色沉浸底 + 控亮平衡 | `#161616` → `#262626` → `#393939`（递增） | `#161616` / `#1F1F1F` + 浅阶卡片 |
