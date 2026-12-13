# 账小幽 · 3D

最新一版 2D 设定的实时 3D 版。白色钟形身体、钝圆小耳、六个波浪裙边、青绿渐变、胸前渐变 Z，以及两只加大的小脚。

- 尺寸：约 **360 × 312 × 316 mm**（桌面手办尺度）
- 网格：**12 个 mesh / 12,526 顶点 / 18,926 三角面**
- 坐标：**Y up，+Z 为正脸方向**
- 资产：`mascot-3d.glb`（505 KB，glTF 2.0 二进制）

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.html` | 实时 3D 展示页，可拖拽旋转、滚轮缩放 |
| `mascot-3d.glb` | 主资产，glTF 2.0 binary，含顶点色与 8 个材质 |
| `mascot-3d.gltf` | 同一模型的 JSON 版（buffer 内嵌，670 KB） |
| `model-stats.json` | 尺寸、包围盒、网格数量统计 |
| `viewer.js` | Three.js 打包后的查看器（离线可用） |
| `viewer-src.js` | 查看器源码 |
| `build-model.mjs` | 程序化重建模型并重新导出 GLB/GLTF |
| `package.json` | 重建依赖（three / esbuild） |
| `fonts/` | 展示页字体 |
| `mascot-32.svg` | 页头 / favicon 用的 2D 小图标 |

## 查看

在工作台里直接打开 `index.html` 即可。若要在工作台外单独打开，建议在目录里起一个静态服务：

```bash
python -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/
```

直接双击 `index.html`（file://）时，浏览器可能因为跨源策略拒绝加载 `.glb`，这时页面会显示「模型没载入」。

## 材质与结构

- 身体：单张参数化钟形网格，底部 6 个波浪瓣（每半圈 3 个），顶点色从白过渡到青绿。
- 耳朵：带 bevel 的挤出三角，**内缘接近垂直**，顶尖由 0.06 单位 bevel 形成 4–6px 钝角。
- 脚：两个前移的黑色胶囊体，从裙摆下方露出，能“站住”。
- 眼睛：两个压扁的球体，粗糙度调高，避免出现纯绿高光。
- 胸前 Z：独立挤出网格，**顶点色从 #0B3A6B → #0D6E8C → #00E08A**，不是纯绿。
- 裙摆渐变：顶点色，约下 30% 开始变浅青绿，不是整只染色。

## 重建

```bash
pnpm install
pnpm build:model
pnpm build:viewer
```

`build:model` 会在当前目录重新写 `mascot-3d.glb`、`mascot-3d.gltf`、`model-stats.json`。

## 验证

用 `gltf-validator` 校验通过：**0 errors / 0 warnings / 0 infos**。

## 备注

- 3D 包围盒高 360 mm，比 2D 的 356 mm 多 4 mm，来自耳朵 bevel 的圆角；视觉比例不变。
- 展示页的绿色光晕是查看器里的加法混合圆盘，不烘焙在 GLB 里；换到别的引擎时需要自己补一盏底部光或一个发光面片。
