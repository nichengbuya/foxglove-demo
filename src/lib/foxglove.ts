// Helpers that recognise well-known Foxglove message shapes from decoded
// payloads (protobuf or JSON) and turn them into plain data the panels can use.

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
export type PointCloudData = {
  points: Float32Array; // packed [x, y, z, x, y, z, ...]
  count: number;
  frameId?: string;
};

type PackedField = { name?: string; offset?: number; type?: number; datatype?: number };

/**
 * Parse a point cloud into xyz floats. Handles both foxglove.PointCloud
 * (point_stride + field.type) and ROS 2 sensor_msgs/PointCloud2
 * (point_step + field.datatype).
 */
export function asPointCloud(data: unknown): PointCloudData | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;

  const raw = record.data;
  const fields = record.fields;
  const stride = (record.point_stride ?? record.pointStride ?? record.point_step) as
    | number
    | undefined;
  if (!(raw instanceof Uint8Array) || !Array.isArray(fields) || !stride) return null;

  const find = (name: string) =>
    (fields as PackedField[]).find((field) => field.name === name);
  const fx = find('x');
  const fy = find('y');
  const fz = find('z');
  if (!fx || !fy || !fz) return null;

  const typeOf = (field: PackedField) => field.type ?? field.datatype;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = Math.floor(raw.byteLength / stride);
  const points = new Float32Array(count * 3);

  // NumericType/PointField datatype: FLOAT64 = 8, otherwise treat as FLOAT32.
  const read = (offset: number, type?: number) =>
    type === 8 ? view.getFloat64(offset, true) : view.getFloat32(offset, true);

  for (let i = 0; i < count; i += 1) {
    const base = i * stride;
    points[i * 3] = read(base + (fx.offset ?? 0), typeOf(fx));
    points[i * 3 + 1] = read(base + (fy.offset ?? 0), typeOf(fy));
    points[i * 3 + 2] = read(base + (fz.offset ?? 0), typeOf(fz));
  }

  return { points, count, frameId: record.frame_id as string | undefined };
}

export type CompressedImageData = { bytes: Uint8Array; format: string };

/** Parse a foxglove.CompressedImage (JPEG/PNG bytes + format). */
export function asCompressedImage(data: unknown): CompressedImageData | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (record.data instanceof Uint8Array && typeof record.format === 'string') {
    // A CompressedPointCloud also has {data, format} — exclude it via its fields.
    if ('fields' in record) return null;
    return { bytes: record.data, format: record.format };
  }
  return null;
}

export type CompressedPointCloudData = { bytes: Uint8Array; format: string; frameId?: string };

/** Parse a foxglove.CompressedPointCloud (Draco-encoded bytes + format="draco"). */
export function asCompressedPointCloud(data: unknown): CompressedPointCloudData | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  // Distinguish from a normal PointCloud (which carries `fields`) and from an
  // image (image formats are jpeg/png/webp).
  if ('fields' in record) return null;
  if (record.data instanceof Uint8Array && typeof record.format === 'string') {
    const format = record.format.toLowerCase();
    if (format === 'draco') {
      return { bytes: record.data, format, frameId: record.frame_id as string | undefined };
    }
  }
  return null;
}

export type Pose3D = {
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
};

/**
 * Extract a 3D pose from several shapes:
 *  - foxglove.FrameTransform  (translation + rotation)
 *  - foxglove.PoseInFrame     (pose.position + pose.orientation)
 *  - a flat { x, y, theta }   (our JSON demo)
 */
export function asPose3D(data: unknown): Pose3D | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const pose = record.pose as Record<string, unknown> | undefined;

  const translation =
    (record.translation as Record<string, unknown>) ??
    (pose?.position as Record<string, unknown>) ??
    (typeof record.x === 'number' ? record : null);
  if (!translation) return null;

  const rotation =
    (record.rotation as Record<string, unknown>) ??
    (pose?.orientation as Record<string, unknown>) ??
    undefined;

  let q = { x: 0, y: 0, z: 0, w: 1 };
  if (rotation) {
    q = {
      x: num(rotation.x),
      y: num(rotation.y),
      z: num(rotation.z),
      w: typeof rotation.w === 'number' ? rotation.w : 1,
    };
  } else if (typeof record.theta === 'number') {
    const half = record.theta / 2;
    q = { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
  }

  return {
    x: num(translation.x),
    y: num(translation.y),
    z: num(translation.z),
    qx: q.x,
    qy: q.y,
    qz: q.z,
    qw: q.w,
  };
}

export type SceneBox = {
  position: [number, number, number];
  size: [number, number, number];
  q: [number, number, number, number];
  color?: [number, number, number, number];
  label?: string;
};

/** Extract cube primitives (+ paired text labels) from a foxglove.SceneUpdate. */
export function asSceneBoxes(data: unknown): SceneBox[] | null {
  if (!data || typeof data !== 'object') return null;
  const entities = (data as Record<string, unknown>).entities;
  if (!Array.isArray(entities)) return null;

  const boxes: SceneBox[] = [];
  for (const entity of entities) {
    const cubes = (entity as Record<string, unknown>)?.cubes;
    const texts = (entity as Record<string, unknown>)?.texts;
    if (!Array.isArray(cubes)) continue;
    cubes.forEach((cube, index) => {
      const c = cube as Record<string, unknown>;
      const pose = c.pose as Record<string, unknown> | undefined;
      const position = pose?.position as Record<string, unknown> | undefined;
      const orientation = pose?.orientation as Record<string, unknown> | undefined;
      const size = c.size as Record<string, unknown> | undefined;
      const color = c.color as Record<string, unknown> | undefined;
      if (!size) return;
      const textEntry = Array.isArray(texts)
        ? (texts[index] as Record<string, unknown> | undefined)
        : undefined;
      boxes.push({
        position: [num(position?.x), num(position?.y), num(position?.z)],
        size: [num(size.x), num(size.y), num(size.z)],
        q: [
          num(orientation?.x),
          num(orientation?.y),
          num(orientation?.z),
          typeof orientation?.w === 'number' ? orientation.w : 1,
        ],
        color: color
          ? [num(color.r), num(color.g), num(color.b), typeof color.a === 'number' ? color.a : 1]
          : undefined,
        label: typeof textEntry?.text === 'string' ? textEntry.text : undefined,
      });
    });
  }
  return boxes;
}

export type SceneLine = {
  points: [number, number, number][];
  color?: [number, number, number, number];
};

/** Extract line primitives (e.g. the ego trajectory) from a foxglove.SceneUpdate. */
export function asSceneLines(data: unknown): SceneLine[] | null {
  if (!data || typeof data !== 'object') return null;
  const entities = (data as Record<string, unknown>).entities;
  if (!Array.isArray(entities)) return null;

  const lines: SceneLine[] = [];
  for (const entity of entities) {
    const prims = (entity as Record<string, unknown>)?.lines;
    if (!Array.isArray(prims)) continue;
    for (const prim of prims) {
      const p = prim as Record<string, unknown>;
      const pts = p.points;
      if (!Array.isArray(pts) || pts.length < 2) continue;
      const color = p.color as Record<string, unknown> | undefined;
      lines.push({
        points: pts.map((pt) => {
          const point = pt as Record<string, unknown>;
          return [num(point.x), num(point.y), num(point.z)] as [number, number, number];
        }),
        color: color
          ? [num(color.r), num(color.g), num(color.b), typeof color.a === 'number' ? color.a : 1]
          : undefined,
      });
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Render payload: the pre-extracted, render-ready form of a single message.
// This is what the (off-main-thread) worker produces so the main thread never
// has to decode protobuf / build point-cloud float arrays during playback.
// ---------------------------------------------------------------------------

// A glTF model primitive (e.g. the ego car): pose + optional external URL + scale.
export type SceneModel = {
  pose: Pose3D;
  url?: string;
  scale: [number, number, number];
};

export type TopicKind = 'pointcloud' | 'image' | 'video' | 'scene' | 'pose' | 'other';

export type RenderPayload = {
  points?: Float32Array; // packed xyz for a point cloud
  count?: number;
  dracoBytes?: Uint8Array; // draco-compressed cloud, decoded on the main thread
  image?: { bytes: Uint8Array; format: string };
  // foxglove.CompressedVideo frame (H.264/H.265 …) — decoded via WebCodecs.
  video?: { bytes: Uint8Array; format: string; keyframe: boolean };
  boxes?: SceneBox[];
  lines?: SceneLine[];
  pose?: Pose3D | null;
  // For foxglove.FrameTransform: which frames this transform connects, so the
  // viewer can pick the world→ego transform out of a whole tf tree.
  transform?: { parent: string; child: string };
  // A model primitive (e.g. the ego car in a SceneUpdate).
  model?: SceneModel | null;
};

/** Classify a topic by its schema name (cheap — no message decoding). */
export function classifyTopicKind(schemaName: string | undefined): TopicKind {
  const name = (schemaName ?? '').toLowerCase();
  if (name.includes('compressedvideo')) return 'video';
  if (name.includes('compressedimage')) return 'image';
  if (name.includes('pointcloud')) return 'pointcloud'; // incl. CompressedPointCloud
  if (name.includes('sceneupdate')) return 'scene';
  if (name.includes('frametransform') || name.includes('pose')) return 'pose';
  return 'other';
}

/** foxglove.CompressedVideo → raw encoded bytes + codec format ("h264" …). */
export function asCompressedVideo(data: unknown): { bytes: Uint8Array; format: string } | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (record.data instanceof Uint8Array && typeof record.format === 'string') {
    return { bytes: record.data, format: record.format };
  }
  return null;
}

/**
 * Whether an Annex-B video frame contains a keyframe (independently decodable).
 * H.264: NAL type 5 (IDR) / 7 (SPS). H.265: NAL types 16–21 (IRAP) / 32–34.
 */
export function videoFrameIsKeyframe(bytes: Uint8Array, format: string): boolean {
  const hevc = /h265|hevc/i.test(format);
  const n = bytes.length;
  let i = 0;
  while (i + 3 < n) {
    const isStart3 = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1;
    const isStart4 =
      bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1;
    if (isStart3 || isStart4) {
      const h = i + (isStart4 ? 4 : 3);
      if (h < n) {
        if (hevc) {
          const t = (bytes[h] >> 1) & 0x3f;
          if ((t >= 16 && t <= 21) || (t >= 32 && t <= 34)) return true;
        } else {
          const t = bytes[h] & 0x1f;
          if (t === 5 || t === 7) return true;
        }
      }
      i = h;
    } else {
      i += 1;
    }
  }
  return false;
}

/** Extract the pose of the first ModelPrimitive in a foxglove.SceneUpdate. */
export function asSceneModel(data: unknown): SceneModel | null {
  if (!data || typeof data !== 'object') return null;
  const entities = (data as Record<string, unknown>).entities;
  if (!Array.isArray(entities)) return null;
  for (const entity of entities) {
    const models = (entity as Record<string, unknown>)?.models;
    if (!Array.isArray(models) || models.length === 0) continue;
    const m = models[0] as Record<string, unknown>;
    const pose = m.pose as Record<string, unknown> | undefined;
    const position = pose?.position as Record<string, unknown> | undefined;
    const orientation = pose?.orientation as Record<string, unknown> | undefined;
    const scale = m.scale as Record<string, unknown> | undefined;
    const url = typeof m.url === 'string' && m.url ? m.url : undefined;
    return {
      pose: {
        x: num(position?.x),
        y: num(position?.y),
        z: num(position?.z),
        qx: num(orientation?.x),
        qy: num(orientation?.y),
        qz: num(orientation?.z),
        qw: typeof orientation?.w === 'number' ? orientation.w : 1,
      },
      url,
      scale: [num(scale?.x) || 1, num(scale?.y) || 1, num(scale?.z) || 1],
    };
  }
  return null;
}

/** foxglove.FrameTransform → the pair of frames it connects. */
export function asFrameIds(data: unknown): { parent: string; child: string } | null {
  if (!data || typeof data !== 'object') return null;
  const r = data as Record<string, unknown>;
  const parent = (r.parent_frame_id ?? r.parentFrameId) as unknown;
  const child = (r.child_frame_id ?? r.childFrameId) as unknown;
  if (typeof parent === 'string' && typeof child === 'string') return { parent, child };
  return null;
}

/** Whether a frame name looks like a fixed/world frame (tf tree root). */
export function isWorldFrame(name: string | undefined): boolean {
  return !!name && /^(map|world|odom|earth|global)$/i.test(name);
}

/** Turn a decoded message into its render-ready payload for a given topic kind. */
export function extractRenderPayload(kind: TopicKind, data: unknown): RenderPayload | null {
  switch (kind) {
    case 'pointcloud': {
      const cloud = asPointCloud(data);
      if (cloud) return { points: cloud.points, count: cloud.count };
      const draco = asCompressedPointCloud(data);
      // Copy: the bytes are a view into the shared decompressed chunk buffer,
      // which must not be transferred (it would neuter other messages' views).
      if (draco) return { dracoBytes: draco.bytes.slice() };
      return null;
    }
    case 'image': {
      const image = asCompressedImage(data);
      // Copy for the same reason — bytes alias the shared chunk buffer.
      return image ? { image: { bytes: image.bytes.slice(), format: image.format } } : null;
    }
    case 'video': {
      const video = asCompressedVideo(data);
      if (!video) return null;
      const bytes = video.bytes.slice(); // copy off the shared chunk buffer
      return { video: { bytes, format: video.format, keyframe: videoFrameIsKeyframe(bytes, video.format) } };
    }
    case 'scene': {
      const boxes = asSceneBoxes(data) ?? [];
      const lines = asSceneLines(data) ?? [];
      const model = asSceneModel(data);
      if (!boxes.length && !lines.length && !model) return null;
      return { boxes, lines, model };
    }
    case 'pose': {
      const pose = asPose3D(data);
      if (!pose) return null;
      return { pose, transform: asFrameIds(data) ?? undefined };
    }
    default:
      return null;
  }
}

/** Collect the transferable ArrayBuffers inside a render payload. */
export function renderPayloadTransferables(payload: RenderPayload | null): ArrayBuffer[] {
  if (!payload) return [];
  const out: ArrayBuffer[] = [];
  if (payload.points) out.push(payload.points.buffer as ArrayBuffer);
  if (payload.dracoBytes) out.push(payload.dracoBytes.buffer as ArrayBuffer);
  if (payload.image) out.push(payload.image.bytes.buffer as ArrayBuffer);
  if (payload.video) out.push(payload.video.bytes.buffer as ArrayBuffer);
  return out;
}
