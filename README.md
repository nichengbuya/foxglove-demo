# MCAP Replay Viewer

A Next.js app that replays and visualizes **MCAP** robotics / autonomous-driving
logs — 3D point clouds, camera images, 3D bounding boxes + labels, ego pose and
trajectory — with a Foxglove-style timeline. Large files are streamed on demand
(index-only open + windowed byte-range reads + Web Worker decoding + double
buffering), so multi-hundred-MB / GB files open instantly and play smoothly.

一个基于 Next.js 的 **MCAP** 机器人 / 自动驾驶日志回放可视化工具 —— 展示 3D 点云、
相机图像、3D 包围框与标签、自车位姿与轨迹，配 Foxglove 风格的时间轴。大文件采用按需
流式加载（只读索引打开 + 窗口化字节范围读取 + Web Worker 解码 + 双缓冲），因此几百 MB
乃至 GB 级文件也能秒开、流畅播放。

---

## 1. Getting started / 快速开始

```bash
npm install
npm run dev
```

Open / 打开 [http://localhost:3000](http://localhost:3000).

- Viewer / 可视化页面: [http://localhost:3000/viewer](http://localhost:3000/viewer)
- The `/download` page generates and downloads a minimal valid `.mcap`.
- `/download` 页面会即时生成并下载一个最小但合法的 `.mcap`。

---

## 2. Loading data / 加载数据

In the viewer you can load a recording three ways:

在可视化页面有三种加载方式：

- **Drag & drop** any `.mcap` file onto the page. Files > 50 MB automatically use
  the streaming (windowed) path.
  **拖拽**任意 `.mcap` 文件到页面。大于 50 MB 的文件自动走流式（窗口化）加载。
- **示例 (Sample)** button — loads the small startup clip.
  **示例**按钮 —— 加载启动用的小片段。
- **大文件 (Large file)** button — streams a large file over HTTP Range.
  **大文件**按钮 —— 通过 HTTP Range 流式加载大文件。

The panels (3D / Image / Raw), the topic sidebar, and the bottom timeline all
follow a single playhead. During streaming the timeline shows a **buffered**
range (light bar) ahead of the playhead; if playback catches up to unbuffered
data it shows **缓冲中…** and resumes automatically once more data loads.

各面板（3D / Image / Raw）、左侧 topic 列表、底部时间轴都跟随同一个播放头。流式播放时，
时间轴会显示播放头前方**已缓冲**的浅色区间；若播放追上了未缓冲数据，会显示**缓冲中…**，
待数据加载完成后自动继续。

---

## 3. Sample MCAP data / 样例数据

The viewer loads recordings from `public/samples/`. These `.mcap` files are
**large binary data and are git-ignored** — generate them locally.

可视化页面从 `public/samples/` 读取录制文件。这些 `.mcap` 是**大体积二进制数据、已被
git 忽略**，需要在本地生成。

Files the app references / 应用引用的文件:

- `public/samples/nuscenes-scene0.mcap` — small clip auto-loaded on startup.
  启动时自动加载的小片段。
- `public/samples/nuscenes-mega.mcap` — the recording behind the **大文件** button
  (streamed via HTTP Range + Web Worker + double-buffering).
  **大文件**按钮加载的录制（HTTP Range + Web Worker + 双缓冲流式加载）。

If missing, the app still runs; panels show an empty/error state until you drop
in an `.mcap`.

文件缺失时应用仍可运行；在拖入 `.mcap` 前，面板显示空/错误状态。

### 3.1 Prerequisites / 前置依赖

```bash
pip install mcap mcap-protobuf-support foxglove-schemas-protobuf
```

### 3.2 Generate the streaming-demo file / 生成流式演示文件

`sample-data/generate_mega.py` re-emits a **base recording** into a fresh
chunked + zstd MCAP that the **大文件** button loads.

`sample-data/generate_mega.py` 会把一个**基准录制**重新写成分块 + zstd 的 MCAP，供
**大文件**按钮加载。

```bash
# From the project root / 在项目根目录:
python3 sample-data/generate_mega.py [SOURCE.mcap] [OUTPUT.mcap] [LOOPS]
```

Defaults / 默认值:

- `SOURCE` = `public/samples/nuscenes-scene0-full.mcap`
- `OUTPUT` = `public/samples/nuscenes-mega.mcap`
- `LOOPS`  = `1` — emit the recording once / 只输出一次

Raise `LOOPS` to concatenate the recording N times (growing time offset) for a
bigger stress-test file (e.g. `LOOPS=3` ≈ 1 GB):

调大 `LOOPS` 可将录制按时间顺延拼接 N 次，得到更大的压力测试文件（如 `LOOPS=3` ≈ 1 GB）：

```bash
python3 sample-data/generate_mega.py \
  public/samples/nuscenes-scene0-full.mcap \
  public/samples/nuscenes-mega.mcap 3
```

### 3.3 Bring your own base recording / 使用你自己的基准录制

The generator preserves the source’s schemas/channels verbatim, so **any**
Foxglove-schema MCAP works as `SOURCE`. The viewer recognises:

生成器会原样保留来源文件的 schema/channel，因此**任意** Foxglove-schema 的 MCAP 都可作为
`SOURCE`。可视化页面可识别：

- `foxglove.PointCloud` — 3D point cloud / 3D 点云
- `foxglove.CompressedImage` — camera images (JPEG/PNG) / 相机图像
- `foxglove.FrameTransform` / `foxglove.PoseInFrame` — ego pose / 自车位姿
- `foxglove.SceneUpdate` — 3D boxes, labels, trajectory lines / 3D 框、标签、轨迹线

```bash
python3 sample-data/generate_mega.py /path/to/your.mcap public/samples/nuscenes-mega.mcap 1
```

> The original nuScenes-derived base files were converted from the nuScenes
> `v1.0-mini` dataset; that one-off converter is not included here. Use your own
> Foxglove-schema MCAP as the base if you don’t have the nuScenes files.
>
> nuScenes 相关的基准文件由 nuScenes `v1.0-mini` 数据集转换而来；该一次性转换脚本未包含
> 在本仓库。若没有 nuScenes 文件，请用你自己的 Foxglove-schema MCAP 作为 base。

---

## 4. Project structure / 项目结构

- `src/app/viewer/page.tsx` — viewer UI, playback clock, windowed streaming
  orchestration. 可视化界面、播放时钟、窗口化流式调度。
- `src/app/viewer/PointCloudPanel.tsx` — three.js 3D panel (point cloud, boxes,
  labels, trajectory, glTF car). three.js 3D 面板。
- `src/lib/mcap-browser.ts` — full in-memory MCAP parser + shared decoders.
  全量内存解析器 + 通用解码器。
- `src/lib/mcap-index.ts` — index-only reader (footer + summary + chunk index).
  只读索引解析器。
- `src/lib/mcap-window.ts` — windowed reader (fetch + decode only the chunks
  around the playhead, LRU-cached). 窗口化读取器（只取播放头附近的块，LRU 缓存）。
- `src/lib/mcap.worker.ts` / `mcap-worker-client.ts` — off-main-thread decode +
  render-ready extraction, transferable results. Web Worker 解码 + 渲染就绪抽取。
- `src/lib/foxglove.ts` — recognises Foxglove message shapes for the panels.
  识别 Foxglove 消息结构供面板使用。
- `src/lib/byte-reader.ts` — `Blob.slice` (local) and HTTP Range (remote) readers.
  本地/远程字节读取器。
- `src/app/api/download/route.ts` + `src/lib/mcap.ts` — minimal `.mcap` writer for
  the `/download` demo. `/download` 用的最小 MCAP writer。
