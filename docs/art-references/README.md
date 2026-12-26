---
title: 美术与版式参考手册总索引（六大官方设计体系拆解）
source_post: https://x.com/Jackmudr/status/2136139188940710142
source_video_post: https://x.com/jackluos3lpo/status/2135264321584128336
verified_at: 2026-12-26
scope: AI PPT 工作流视觉规范、版式栅格、间距刻度、配色与字阶参考基座
---

# 美术与版式参考手册总索引

本目录基于 X（Twitter）原贴 [`@Jackmudr/status/2136139188940710142`](https://x.com/Jackmudr/status/2136139188940710142) 及其内嵌的 6 家大厂官方设计规范文档（经 2026-12-26 实测抓取与核验）拆解而成，供 AI PPT 工作流及桌面应用画布直接检索消费。

> **事实边界声明（重要）**
> 1. **原贴真实定位**：经核实原贴全文，[`@Jackmudr`](https://x.com/Jackmudr/status/2136139188940710142)（2026-12-24 发布，并引用 [`@jackluos3lpo`](https://x.com/jackluos3lpo/status/2135264321584128336) 2026-12-22 发布的 18 秒演示视频）是一篇**集成 6 家科技大厂官方 UI/前端设计规范、将其固化为 `DESIGN.md` 与 Agent Skill 的工作流指南**，并非独立撰写的“纯 PPT 风格画册”。
> 2. **双层严谨拆解**：本目录严格区分 **【实测原规范】**（逐项来自原贴文本、18 秒视频拆帧及 6 家官方设计文档原文）与 **【PPT 16:9 迁移映射】**（基于原规范栅格、间距、字阶与对比度指标推导的幻灯片工程规则，明确标注推导边界，零脑补原贴未提及内容）。

---

## 目录索引

| 文件 | 定位 | 核心覆盖维度 | 适用 Agent 角色 |
|---|---|---|---|
| [01-source-post-and-workflow.md](./01-source-post-and-workflow.md) | 原贴归档与工作流 | 原贴全文、视频 18 秒逐段拆帧、`DESIGN.md` + Skill 原版 Prompt、截图自检闭环 | Skill 编写 / 提示词编排 |
| [02-style-apple-hig-and-m3.md](./02-style-apple-hig-and-m3.md) | 流派一：极简叙事与自适应 | Apple HIG（层级/安全区/tvOS 大屏/字体色彩）+ Google M3（断点/三大规范布局/5 角色字阶与色彩） | 发布会 / Keynote / 故事叙事流 |
| [03-style-carbon-and-antd.md](./03-style-carbon-and-antd.md) | 流派二：高密度信息与看板 | IBM Carbon（2x Grid/13 级间距/Plex 双字阶/明暗分层）+ Ant Design（24 栏栅格/120 色盘/等宽数字） | **Phase 1 主力**：科研汇报 / 竞赛答辩 / 数据看板流 |
| [04-style-fluent2-and-atlassian.md](./04-style-fluent2-and-atlassian.md) | 流派三：秩序感与协作架构 | Microsoft Fluent 2（4px 间距/4 类网格/对齐法则）+ Atlassian（8px Space Tokens/视觉微调/Metric 大字） | 企业技术方案 / 产品评审 / 路线图流 |
| [05-visual-dimensions-cross-matrix.md](./05-visual-dimensions-cross-matrix.md) | 跨流派视觉维度对照 | 6 厂栅格、间距刻度、字阶、对比度横向总表 + 反“AI 塑料感”7 条校验规则 + 16:9 Token 基准 | 布局引擎 / 视觉 Lint 校验器 |

---

## 原始集成清单与核验状态（核验日期：2026-12-26）

| # | 设计体系 | 原贴收录链接（已核验） | 补充核验的官方基础页 |
|---|---|---|---|
| ① | **Apple Human Interface Guidelines** | [Layout](https://developer.apple.com/design/human-interface-guidelines/layout) | [Typography](https://developer.apple.com/design/human-interface-guidelines/typography)、[Color](https://developer.apple.com/design/human-interface-guidelines/color) |
| ② | **Google Material Design 3** | [Canonical Examples Overview](https://m3.material.io/foundations/layout/canonical-examples/overview) | M3 Layout Breakpoints / Typography Roles / Color Roles（经官方站点检索核验） |
| ③ | **Microsoft Fluent 2** | [Layout](https://fluent2.microsoft.design/layout) | [Typography](https://fluent2.microsoft.design/typography)、[Color](https://fluent2.microsoft.design/color) |
| ④ | **IBM Carbon Design System** | [Spacing Overview](https://carbondesignsystem.com/building-blocks/foundations/spacing/overview) | [2x Grid](https://carbondesignsystem.com/building-blocks/foundations/2x-grid/overview)、[Typography](https://carbondesignsystem.com/building-blocks/foundations/typography/overview)、[Color](https://carbondesignsystem.com/building-blocks/foundations/color/overview) |
| ⑤ | **Atlassian Design System** | [Spacing](https://atlassian.design/foundations/spacing/) | [Grid](https://atlassian.design/foundations/grid/)、[Typography](https://atlassian.design/foundations/typography/) |
| ⑥ | **Ant Design** | [Layout](https://ant.design/docs/spec/layout/)（另核验官方 `layout.md`） | [Colors](https://ant.design/docs/spec/colors/)、[Font](https://ant.design/docs/spec/font/) |

---

## 流派组合与场景选型矩阵

原贴明确强调：**不要把 6 套规范同时塞给 AI**，应按场景选择 1–2 套互补体系并统一项目 Design Tokens，避免视觉体系冲突。

| 原贴推荐组合 | 原贴适用场景 | PPT 工作流“流”映射（工程推导） | 主导栅格与基准 | 核心视觉气质 | 详见文档 |
|---|---|---|---|---|---|
| **Apple HIG + Material Design 3** | 个人网站、移动端应用 | 发布会 Keynote、故事叙事流、视觉冲击封面/章节页 | 8dp 基准 + 大安全边距（tvOS 60/80pt）+ 三类规范多栏 | 高留白、大字号、通透层级、聚焦单一叙事主线 | [02-style-apple-hig-and-m3.md](./02-style-apple-hig-and-m3.md) |
| **IBM Carbon + Ant Design** | SaaS 产品、数据看板 | **Phase 1 主力**：高密度科研汇报、竞赛答辩、实验数据/架构总览流 | 8px 基准 + 16 栏（Carbon）/ 24 栏（AntD）栅格 | 冷静理性、精密秩序、局部高密度而整页克制、强数据可读性 | [03-style-carbon-and-antd.md](./03-style-carbon-and-antd.md) |
| **Microsoft Fluent 2 + Atlassian Design** | 效率工具、团队协作软件 | 技术方案评审、产品路线图、多模块架构与指标汇报流 | 4px（Fluent）/ 8px（Atlassian）基准 + 12 栏网格 | 明确分区、卡片与指标大字清晰、高扫描效率、平衡亲和力 | [04-style-fluent2-and-atlassian.md](./04-style-fluent2-and-atlassian.md) |

---

## AI PPT 工作流快速检索指南

1. **创建新“流”模板时**：先查本页选型矩阵锁定唯一流派（1 主 + 最多 1 辅），再读取对应流派文档（`02` / `03` / `04`），将选定 Token 写入该流的 `DESIGN.md`。
2. **生成页面与版式布局时**：优先读取 [05-visual-dimensions-cross-matrix.md](./05-visual-dimensions-cross-matrix.md) 的统一栅格、间距阶梯与防冲突约束，禁止在单页内随意手写偏离基准刻度的像素/磅值。
3. **构建视觉验收与渲染自检 Skill 时**：参考 [01-source-post-and-workflow.md](./01-source-post-and-workflow.md) 的闭环机制，在导出/渲染后检查对齐关键线、安全区留白、对比度门禁（≥4.5:1 正文 / ≥3:1 大字与图表）与字体阶梯克制性。
