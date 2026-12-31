# 科研机制图 4 阶段矢量重绘与原子栅格规则卡

## 4 阶段闭环（单页限 ≤2 轮）
1. **Designer**：拆解论文机理为节点、流向、层级与色板（严格对齐单流 `art-references` 配色），禁贴整张糊图。
2. **Drawer**：优先用 `ppt-master` SVG→DrawingML（187 矢量形状 + 11 可绑定连接线）绘制 100% 可编辑矢量机制图；公式走原生 OMML，数据图走真 Excel `bySeries`。
3. **Reviewer**：L2 无头 1920×1080 导出实看，核查字号 ≥14pt、箭头附着、无文字截断/遮挡/重叠。
4. **Corrector**：仅修缺陷节点，不破坏已锁定 `<a:spLocks>` 或手改页。

## 原子栅格 5 项硬声明（仅允许显微/电镜/实物原图，严禁偷懒整图截屏）
插入任何位图前必须在工单/元数据显式填齐以下 5 项：
- `raster_reason`：说明为何无法矢量重绘（如 SEM/荧光显微/硬件实拍）。
- `tight_crop`：已紧贴主体裁切无多余白边与原论文图注。
- `atomic_raster_unit=true`：确认是不可再拆的单一物理图像单元。
- `contains_reconstructable_content=false`：确认图内不含可矢量重绘的文字、流程图或坐标轴。
- `decomposition_note`：说明文字标注与引导线已外置为原生可编辑文本框与连接线。
