---
title: 原贴全文归档、演示视频拆帧与 Agent Design Skill 工作流
source_post: https://x.com/Jackmudr/status/2136139188940710142
source_video_post: https://x.com/jackluos3lpo/status/2135264321584128336
verified_at: 2026-12-26
---

# 原贴全文归档、演示视频拆帧与工作流

本文件完整存档目标 X 帖子与关联演示视频贴的实测原文，并拆解其核心方法论如何落地为 AI PPT 工作流的 `DESIGN.md` 与渲染自检闭环。

---

## 一、目标 X 原贴元数据与完整原文（实测存档）

- **作者**：Jack（`@Jackmudr`）
- **原贴 URL**：<https://x.com/Jackmudr/status/2136139188940710142>
- **发布时间**：`2026-12-24 16:37:24 UTC`（长文 Note Tweet，单贴完整自洽）
- **核实时间**：`2026-12-26`
- **附带媒体**：引用 `@jackluos3lpo/status/2135264321584128336/video/1`（18 秒 1920×1080 规范动效演示视频）

### 原文节录与结构化还原

> 为什么你都用上 GPT-6.3 Astra 和 Claude Opus 5.6 了，做个网页还得反复告诉AI：这里太挤了、那里没对齐、这个按钮太丑了？？😂
>
> 其实苹果、谷歌、微软早就把自己的审美写成了公开的设计说明书。
> 小到两个按钮之间隔几个像素，大到整个页面的布局、视觉层级、不同设备上的自适应规则，全都有现成的标准。而且全部免费！
>
> 与其每次让AI凭感觉设计，不如直接把这6家大厂的官方设计规范做成Skill，交给Codex、Claude Code、Muse或者Antigravity。

**原贴收录的 6 家官方规范条目**：

1. **① Apple — Human Interface Guidelines**：苹果官方人机界面设计指南，涵盖布局、留白、视觉层级和不同设备的适配规则。
   - 链接：<https://developer.apple.com/design/human-interface-guidelines/layout>
2. **② Google — Material Design 3**：谷歌的设计系统，尤其适合解决手机、平板和电脑之间的响应式布局问题。
   - 链接：<https://m3.material.io/foundations/layout/canonical-examples/overview>
3. **③ Microsoft — Fluent 2**：微软的 4px 间距体系，通过统一的间距规则控制组件关系和视觉层级。
   - 链接：<https://fluent2.microsoft.design/layout>
4. **④ IBM — Carbon Design System**：从 2px 到 64px 的标准间距体系（注：官网实际延伸至 `$spacing-13` 160px），特别适合信息密集型页面和企业级应用。
   - 链接：<https://carbondesignsystem.com/building-blocks/foundations/spacing/overview>
5. **⑤ Atlassian — Design System**：适合复杂项目的全局间距管理，让几十个页面也能保持统一的视觉风格。
   - 链接：<https://atlassian.design/foundations/spacing/>
6. **⑥ Ant Design**：经典的 24 栏栅格布局系统，做管理后台、数据看板和 SaaS 产品非常实用。
   - 链接：<https://ant.design/docs/spec/layout/>

**原贴给出的按项目类型组合策略**：

- 个人网站、移动端应用：**Apple HIG + Material Design 3**
- SaaS 产品、数据看板：**IBM Carbon + Ant Design**
- 效率工具、团队协作软件：**Microsoft Fluent 2 + Atlassian Design**

---

## 二、原贴内置 Agent 提示词模板（原样存档）

原贴强调的核心玩法是：**让编程/设计 Agent 直接读取官方文档，提炼成持久生效的 `DESIGN.md` 与可复用 Design Skill，并强制引入渲染截图自检**。

```text
请完整阅读以上6套官方设计规范，结合当前项目的定位、目标用户和技术栈，选择最合适的设计体系。

提取其中的栅格布局、间距刻度、组件对齐、视觉层级、留白原则和响应式断点规则。

在项目根目录生成 DESIGN.md，并将设计规范与视觉检查流程封装成一个可复用的前端设计Skill。

统一项目中的 Design Tokens，禁止随意设置间距、圆角、字号和组件尺寸，避免不同设计体系之间出现视觉冲突。

以后每次新建或修改前端页面时，必须先读取设计规范，完成后实际渲染页面截图，检查对齐、留白、视觉层级和移动端适配，发现问题自动修正。

不要只给我建议，直接完成文件创建、Skill配置和验证。
```

---

## 三、关联视频贴与 18 秒演示逐段拆帧（实测观片记录）

- **视频来源贴**：jackluos（`@jackluos3lpo`）— <https://x.com/jackluos3lpo/status/2135264321584128336>（发布于 `2026-12-22 06:41:00 UTC`，同样汇总上述 6 条官方链接并制作 18 秒可视化动效演示）
- **实测拆帧（1920×1080，18 秒，深色画布展示 6 个核心版式机制）**：

| 时间段 | 右上角标注 | 画面展示的核心设计机制 | 可迁移至 PPT / 画布的动效与版式启发 |
|---|---|---|---|
| `00:00–00:02` | `Apple / Safe area` | 底部留出系统安全区横条，上方为毛玻璃胶囊工具栏，4 枚线性图标随焦点滑动产生柔和点阵光晕 | 投影页脚/安全边距保护；浮动导航或聚焦指示器用轻量高光而非厚重色块 |
| `00:03–00:05` | `Google / Adaptive layout` | 正方形封面卡片（"LUMEN"）平滑展开为左图右文双栏播放器（封面 + 标题 + 音频波形 + 播放控制） | **跨页 Morph 平滑切换典型范式**：从“单焦点封面卡片”无缝展开为“左图右文详情双栏” |
| `00:06–00:08` | `Microsoft / 4 px grid` | 5 枚圆角深色发光图标在水平轴上按 `4 px` → `8 px` → `16 px` 刻度动态拉开间距，底部标尺实时对齐 | 间距变化遵循 4px 整数倍节奏；用间距紧凑/疏离直接表达元素亲密关系 |
| `00:09–00:11` | `IBM / Spacing scale` | 蓝色条形频谱随 `$spacing-03 / 8 px` → `$spacing-05 / 16 px` → `$spacing-06 / 24 px` 均匀扩张密度 | 通过切换语义间距 Token（而非手调像素）整体调控图表/列表的呼吸感与密度 |
| `00:12–00:14` | `Atlassian / Space tokens` | 3 张横向列表卡片在底部切换 `space.100`（8px）与 `space.200`（16px）时平滑调整垂直行距 | 同类列表项保持等距（Similarity）；通过单一 Token 档位切换紧凑/舒展版式 |
| `00:15–00:17` | `Ant Design / 24 columns` | 底层显露 24 条竖直栅格参考线，3 张卡片（Ember / Tidal / Jade）按 `9+8+7` → `11+7+6` → `6+12+6` 栏比例平滑重排 | **24 栏可整除性优势**：同时兼容 2/3/4/6/8 等分及非对称主次分栏（如 `6:12:6` 居中聚焦），且总栏数恒为 24 |

---

## 四、向 AI PPT 工作流的方法论映射

> **PPT 16:9 工作流迁移映射（推导，非原贴原文）**

将原贴面向前端开发的 4 步闭环迁移到本项目的“多流 PPT 工作流”中，形成以下可执行流水线：

1. **一“流”一 `DESIGN.md`（防风格串味）**：每个用户自定义流（如“科研汇报流”“竞赛答辩流”“发布会流”）只绑定 1 套主设计体系（最多搭配 1 套辅体系）与唯一 Design Tokens 清单，避免同一份 PPT 混用多种间距体系与字阶。
2. **Token 约束先于坐标生成**：禁止 AI 直接凭感觉写随意 `x/y/w/h` 或任意字号；所有页边距、栏宽、栏沟、卡片内边距、字号必须映射自该流绑定的离散 Token 表。
3. **跨页 Morph 与版式演进**：借鉴视频中 `Google Adaptive layout`（单卡→双栏）与 `Ant Design 24 columns`（`9:8:7` → `6:12:6`）的构图演进，跨页动画优先在**同一栅格体系内重组栏跨度与留白**，确保平滑过渡不跳变。
4. **渲染截图自检闭环**：对应原贴“完成后实际渲染页面截图检查并自动修正”，在 PPT 渲染图（PNG/PDF）上执行对齐关键线、安全区越界、文字溢出、留白率与对比度自动检查。
