# 账小幽 · 3D V2（精细版）

按最新 2D 重做的潮玩手办方向 3D 版：短圆耳、小圆眼、前移的小脚、卷边裙摆、抬高的渐变 Z，以及暖石色摄影棚 + 墨蓝轮廓。

- 尺寸：约 **359 × 312 × 322 mm**
- 网格：**15 个 mesh / 25,023 顶点 / 37,092 三角面 / 10 个材质**
- 坐标：**Y up，+Z 正脸**
- 资产：`mascot-3d-v2.glb`（约 1.0 MB，glTF 2.0 binary）

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.html` | 暖石色摄影棚展示页，拖拽旋转、滚轮缩放、自动旋转 |
| `mascot-3d-v2.glb` | 主资产，glTF 2.0 binary，含 clearcoat / sheen 材质 |
| `mascot-3d-v2.gltf` | 内嵌 buffer 的 JSON 版（1.34 MB） |
| `model-stats.json` | 尺寸、包围盒、网格统计 |
| `viewer-v2.js` | Three.js + EffectComposer 打包后的查看器 |
| `viewer-v2-src.js` | 查看器源码 |
| `build-model-v2.mjs` | 程序化重建 GLB/GLTF |
| `package.json` | three / esbuild 重建依赖 |
| `fonts/` | 展示页字体 |
| `mascot-32.svg` | 页头 / favicon 小图标 |

## 这一版改了什么

- 耳朵从尖角改成**短圆耳**：shape 高 0.52、bevel 0.08，顶端是圆角。
- 眼睛缩小到 **7% 宽**，靠近一点，并加了极小的白色眼神光。
- 脚前移到裙摆前方（z = 1.45），裙摆下能看见两只黑色小脚。
- 胸前 Z 抬高、放大到 46 × 38 mm，用 **#0B3A6B → #0D6E8C → #00E08A** 顶点色；不再加黑色背板。
- 裙摆换成**卷边管** + 只有底部 18% 的浅青绿顶点色，不再是一滩绿。
- 展示页用暖石色背景、顶部柔光、背后的 mint 轮廓；OutlinePass 给模型一圈墨蓝描边。

## 查看

工作台里直接打开 `index.html`。工作台外建议起静态服务：

```bash
python -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/
```

直接双击（file://）时，浏览器可能拒绝加载 `.glb`，页面会显示「模型没载入」。

## 重建

```bash
pnpm install
pnpm build:model
pnpm build:viewer
```

## 说明

- 轮廓（OutlinePass）和脚下光晕是查看器效果，不烘焙在 GLB 里；换引擎需要自己补轮廓和底部光。
- 这是静态网格，没有骨骼/动画；查看器里的浮动和转台是运行时动画。
- V1 仍保留在 `../zhangxiaoyou-3d/`，V2 是这次的新版本。
