'use client';

import { Canvas, useFrame, useLoader, useThree } from '@react-three/fiber';
import { Component, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import {
  asCompressedPointCloud,
  asPointCloud,
  asPose3D,
  asSceneBoxes,
  asSceneLines,
  asSceneModel,
} from '@/lib/foxglove';
import type { Pose3D, SceneBox, SceneLine, SceneModel } from '@/lib/foxglove';
import type { McapMessagePoint } from '@/lib/mcap-browser';
import { decodeDracoPointCloud } from '@/lib/draco';

const CAR_MODEL_URL = '/model/simple_RT6.glb';
const CAR_LENGTH_M = 4.6; // scale the local model to a realistic car length
const LANE_WIDTH_M = 0.1; // lane-marking thickness in metres (fat lines)
// Flip 180° about the vertical axis if the model ends up facing backwards.
const CAR_YAW_OFFSET = 0; // 90° in radians, to rotate the car model to face forward
// Nudge the car up (+) / down (−) in metres to fine-tune ground contact.
const CAR_Z_OFFSET = 0;

// --- Orientation knobs for the recording's OWN glTF model (ModelPrimitive) ---
// These are the ONLY transforms applied on top of what the file specifies, and
// both are rigid rotations — they cannot stretch or squash the model.
// PROVIDED_MODEL_UP_FIX: rotation about X bringing the model's up axis onto the
//   scene's Z-up. Math.PI / 2 for a Y-up glTF, 0 if it is already Z-up,
//   -Math.PI / 2 if it comes out upside down.
const PROVIDED_MODEL_UP_FIX = 0;
// PROVIDED_MODEL_YAW: extra yaw about Z if the car faces the wrong way
// (try Math.PI / 2, -Math.PI / 2 or Math.PI).
const PROVIDED_MODEL_YAW = 0;
// Pure translation applied to the provided model (metres, data frame), for
// nudging placement only. 0 = exactly as authored in the file.
const PROVIDED_MODEL_X_OFFSET = 0;
const PROVIDED_MODEL_Z_OFFSET = 0;

// Everything is authored in the robotics/data frame (X forward, Y left, Z up)
// and the whole scene lives inside a group rotated -90° about X, which is a
// *proper rotation* that maps data-Z-up onto three.js-Y-up (no mirroring).
const DATA_TO_THREE: [number, number, number] = [-Math.PI / 2, 0, 0];

/**
 * Return a value that keeps a stable identity while `key` is unchanged. Unlike
 * useMemo(fn, [dep]), the dependency is an explicit key (e.g. a frame's
 * timestamp), so replacing the source object with a fresh one carrying the same
 * key does NOT recompute — letting three.js reuse GPU buffers across window
 * reloads.
 */
function useStableByKey<T>(key: number | undefined, compute: () => T): T {
  const ref = useRef<{ key: number | undefined; value: T } | null>(null);
  if (!ref.current || ref.current.key !== key) {
    ref.current = { key, value: compute() };
  }
  return ref.current.value;
}

function Controls() {
  const { camera, gl } = useThree();
  const controls = useRef<OrbitControls | null>(null);
  useEffect(() => {
    const orbit = new OrbitControls(camera, gl.domElement);
    orbit.enableDamping = true;
    orbit.dampingFactor = 0.1;
    orbit.maxDistance = 200;
    controls.current = orbit;
    return () => orbit.dispose();
  }, [camera, gl]);
  useFrame(() => controls.current?.update());
  return null;
}

function PointCloud({ points }: { points: Float32Array }) {
  const geometry = useMemo(() => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(points, 3));
    return geom;
  }, [points]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <points geometry={geometry}>
      <pointsMaterial size={0.08} sizeAttenuation color="#0f766e" />
    </points>
  );
}

function makeTextTexture(text: string): { texture: THREE.CanvasTexture; aspect: number } {
  const font = 48;
  const pad = 10;
  const canvas = document.createElement('canvas');
  const measure = canvas.getContext('2d')!;
  measure.font = `600 ${font}px sans-serif`;
  const textWidth = Math.ceil(measure.measureText(text).width);
  canvas.width = textWidth + pad * 2;
  canvas.height = font + pad * 2;
  const ctx = canvas.getContext('2d')!;
  ctx.font = `600 ${font}px sans-serif`;
  ctx.fillStyle = 'rgba(255, 250, 241, 0.9)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#1f2937';
  ctx.textBaseline = 'top';
  ctx.fillText(text, pad, pad);
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  return { texture, aspect: canvas.width / canvas.height };
}

function TextSprite({ text, position }: { text: string; position: [number, number, number] }) {
  const { texture, aspect } = useMemo(() => makeTextTexture(text), [text]);
  useEffect(() => () => texture.dispose(), [texture]);
  const height = 0.9;
  return (
    <sprite position={position} scale={[height * aspect, height, 1]}>
      <spriteMaterial map={texture} depthTest={false} transparent />
    </sprite>
  );
}

function LineStrip({ points, color }: { points: [number, number, number][]; color: string }) {
  // Build a THREE.Line imperatively — the R3F <line> intrinsic collides with
  // the SVG <line> DOM typing, so use <primitive> instead.
  const object = useMemo(() => {
    const arr = new Float32Array(points.length * 3);
    points.forEach((p, i) => {
      arr[i * 3] = p[0];
      arr[i * 3 + 1] = p[1];
      arr[i * 3 + 2] = p[2];
    });
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    return new THREE.Line(geom, new THREE.LineBasicMaterial({ color }));
  }, [points, color]);

  useEffect(
    () => () => {
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
    },
    [object],
  );

  return <primitive object={object} />;
}

function Boxes({ boxes }: { boxes: SceneBox[] }) {
  return (
    <>
      {boxes.map((box, index) => {
        const color = box.color
          ? `rgb(${Math.round(box.color[0] * 255)},${Math.round(box.color[1] * 255)},${Math.round(
              box.color[2] * 255,
            )})`
          : '#d97706';
        return (
          <group key={index}>
            <mesh
              position={box.position}
              quaternion={[box.q[0], box.q[1], box.q[2], box.q[3]]}
            >
              <boxGeometry args={[box.size[0], box.size[1], box.size[2]]} />
              <meshBasicMaterial color={color} wireframe />
            </mesh>
            {box.label ? (
              <TextSprite
                text={box.label}
                position={[box.position[0], box.position[1], box.position[2] + box.size[2] / 2 + 0.35]}
              />
            ) : null}
          </group>
        );
      })}
    </>
  );
}

function Trajectory({ lines }: { lines: SceneLine[] }) {
  return (
    <>
      {lines.map((line, index) => {
        const color = line.color
          ? `rgb(${Math.round(line.color[0] * 255)},${Math.round(line.color[1] * 255)},${Math.round(
              line.color[2] * 255,
            )})`
          : '#0f766e';
        return <LineStrip key={index} points={line.points} color={color} />;
      })}
    </>
  );
}

/**
 * Lane / semantic-map polylines. These are authored in the WORLD frame, while
 * the rest of the scene is ego-centric, so the whole (static) geometry is built
 * once and placed under a group carrying the INVERSE world→ego transform —
 * the GPU does the per-frame work instead of re-transforming points on the CPU.
 */
function LaneLines({ lines, egoPose }: { lines: SceneLine[]; egoPose: Pose3D }) {
  const { size } = useThree();
  const object = useMemo(() => {
    const positions: number[] = [];
    const colors: number[] = [];
    for (const line of lines) {
      const c = line.color ?? [0.2, 0.63, 0.17, 1];
      for (let i = 0; i + 1 < line.points.length; i += 1) {
        const a = line.points[i];
        const b = line.points[i + 1];
        positions.push(a[0], a[1], a[2], b[0], b[1], b[2]);
        colors.push(c[0], c[1], c[2], c[0], c[1], c[2]);
      }
    }
    // Fat lines: plain LineBasicMaterial ignores linewidth in WebGL, so use
    // LineSegments2 with world-unit width to get visibly thick lane markings.
    const geom = new LineSegmentsGeometry();
    geom.setPositions(new Float32Array(positions));
    geom.setColors(new Float32Array(colors));
    const mat = new LineMaterial({
      vertexColors: true,
      worldUnits: true,
      linewidth: LANE_WIDTH_M,
    });
    mat.resolution.set(size.width, size.height);
    const mesh = new LineSegments2(geom, mat);
    mesh.computeLineDistances();
    return mesh;
  }, [lines, size.width, size.height]);

  useEffect(
    () => () => {
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
    },
    [object],
  );

  const placement = useMemo(() => {
    const q = new THREE.Quaternion(egoPose.qx, egoPose.qy, egoPose.qz, egoPose.qw);
    const qInv = q.clone().invert();
    const t = new THREE.Vector3(egoPose.x, egoPose.y, egoPose.z)
      .applyQuaternion(qInv)
      .multiplyScalar(-1);
    return {
      position: [t.x, t.y, t.z] as [number, number, number],
      quaternion: [qInv.x, qInv.y, qInv.z, qInv.w] as [number, number, number, number],
    };
  }, [egoPose]);

  return (
    <group position={placement.position} quaternion={placement.quaternion}>
      <primitive object={object} />
    </group>
  );
}

/**
 * Load the user-supplied glTF car and normalise it into the data frame:
 * upright (Z-up), length along +X (ego forward), scaled to a real car size,
 * centred on X/Y and with its underside sitting on z = 0 (flush to ground).
 * Then place it at the ego pose (expressed in the lidar frame).
 */
function EgoCarModel({ pose }: { pose: Pose3D }) {
  const gltf = useLoader(GLTFLoader, CAR_MODEL_URL);
  const model = useMemo(() => {
    const scene = (gltf.scene as THREE.Object3D).clone(true);

    // glTF is Y-up → rotate to Z-up.
    const upFix = new THREE.Group();
    upFix.rotation.x = Math.PI / 2;
    upFix.add(scene);

    const yawFix = new THREE.Group();
    yawFix.add(upFix);
    yawFix.updateMatrixWorld(true);
    let box = new THREE.Box3().setFromObject(yawFix);
    let size = box.getSize(new THREE.Vector3());

    // Make the longest horizontal dimension the car length (+X).
    if (size.y > size.x) {
      yawFix.rotation.z = Math.PI / 2;
    }
    yawFix.rotation.z += CAR_YAW_OFFSET;

    const scaleGroup = new THREE.Group();
    scaleGroup.add(yawFix);
    scaleGroup.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(scaleGroup);
    size = box.getSize(new THREE.Vector3());
    const length = Math.max(size.x, size.y) || 1;
    scaleGroup.scale.setScalar(CAR_LENGTH_M / length);
    scaleGroup.updateMatrixWorld(true);

    // Centre on X/Y and drop the underside to the ground plane (z = 0).
    box = new THREE.Box3().setFromObject(scaleGroup);
    const center = box.getCenter(new THREE.Vector3());
    scaleGroup.position.set(-center.x, -center.y, -box.min.z);

    const root = new THREE.Group();
    root.add(scaleGroup);
    return root;
  }, [gltf]);

  return (
    <group
      position={[pose.x, pose.y, pose.z + CAR_Z_OFFSET]}
      quaternion={[pose.qx, pose.qy, pose.qz, pose.qw]}
    >
      <primitive object={model} />
    </group>
  );
}

/**
 * Render a glTF model that the recording provides itself (a SceneUpdate
 * ModelPrimitive with a `url`, e.g. Argoverse's ego lexus). Placed at the
 * primitive's pose/scale in the data frame; the inner +90°X converts the
 * glTF's Y-up to the scene's Z-up.
 */
function ProvidedModel({
  url,
  pose,
  scale,
}: {
  url: string;
  pose: Pose3D;
  scale: [number, number, number];
}) {
  const gltf = useLoader(GLTFLoader, url);
  const object = useMemo(() => (gltf.scene as THREE.Object3D).clone(true), [gltf]);

  // Measured lexus.glb (this recording's model): local size X/Y/Z =
  // 4.866 / 1.581 / 2.126 m, bbox X[-3.851,1.015] Y[-0.480,1.101] Z[-1.073,1.053].
  // Shortest axis is Y ⇒ the asset is Y-up, so UP_FIX = +90°X is required.
  // After UP_FIX and the file's own 180°-about-Z pose the car lands at
  // X[-1.015, 3.851] (≈1 m behind / 3.85 m ahead of the origin — i.e. a
  // rear-axle origin), Y[-1.073, 1.053] (width) and Z[-0.480, 1.101] (wheels
  // 0.48 m below the origin = axle height). Offsets below are pure translation
  // for nudging that placement; 0 keeps it exactly as authored.
  return (
    <group position={[pose.x, pose.y, pose.z]} quaternion={[pose.qx, pose.qy, pose.qz, pose.qw]}>
      <group rotation={[0, 0, PROVIDED_MODEL_YAW]}>
        <group
          position={[PROVIDED_MODEL_X_OFFSET, 0, PROVIDED_MODEL_Z_OFFSET]}
          rotation={[PROVIDED_MODEL_UP_FIX, 0, 0]}
          scale={scale}
        >
          <primitive object={object} />
        </group>
      </group>
    </group>
  );
}

/** Falls back to `fallback` if a child (e.g. a remote glTF load) throws. */
class ModelErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export type PointCloudPanelProps = {
  // The current-frame messages for each data source. Each carries either a
  // worker-produced `render` payload (windowed mode — already decoded off the
  // main thread) or a raw `data` object (small in-memory files). Extraction is
  // memoized by message identity so 60fps playhead updates never re-decode.
  cloudMsg?: McapMessagePoint | null;
  poseMsg?: McapMessagePoint | null;
  sceneMsg?: McapMessagePoint | null;
  // A SceneUpdate carrying a ModelPrimitive for the ego car (e.g. /markers/car).
  modelMsg?: McapMessagePoint | null;
  // A SceneUpdate authored in the WORLD frame (lane / semantic map).
  mapSceneMsg?: McapMessagePoint | null;
  // The latest world→ego FrameTransform, used to bring world-frame geometry
  // into the ego-centric view.
  egoMsg?: McapMessagePoint | null;
};

export default function PointCloudPanel({
  cloudMsg,
  poseMsg,
  sceneMsg,
  modelMsg,
  mapSceneMsg,
  egoMsg,
}: PointCloudPanelProps) {
  // Derive each render input keyed by the frame's timestamp, not by message
  // identity. When the window reloads (new message objects for the same frame),
  // the key is unchanged, so we return the SAME array/objects — three.js keeps
  // its GPU buffers and label textures instead of rebuilding them (which is
  // what caused the periodic hitch at every window boundary).
  const points = useStableByKey(cloudMsg?.logTimeMs, () =>
    cloudMsg?.render?.points ?? asPointCloud(cloudMsg?.data)?.points ?? null,
  );
  const dracoBytes = useStableByKey(cloudMsg?.logTimeMs, () =>
    cloudMsg?.render?.dracoBytes ?? asCompressedPointCloud(cloudMsg?.data)?.bytes ?? null,
  );
  const boxes = useStableByKey(sceneMsg?.logTimeMs, () =>
    sceneMsg?.render?.boxes ?? asSceneBoxes(sceneMsg?.data) ?? null,
  );
  const lines = useStableByKey(sceneMsg?.logTimeMs, () =>
    sceneMsg?.render?.lines ?? asSceneLines(sceneMsg?.data) ?? null,
  );
  const pose = useStableByKey(poseMsg?.logTimeMs, () =>
    poseMsg?.render?.pose ?? asPose3D(poseMsg?.data) ?? null,
  );
  // Ego car from a SceneUpdate ModelPrimitive (preferred), else a pose topic.
  const model = useStableByKey(modelMsg?.logTimeMs, () =>
    modelMsg?.render?.model ?? asSceneModel(modelMsg?.data) ?? null,
  );
  const carPose = model?.pose ?? pose;
  // Lane / semantic map: polylines authored in the WORLD frame.
  const mapLines = useStableByKey(mapSceneMsg?.logTimeMs, () =>
    mapSceneMsg?.render?.lines ?? asSceneLines(mapSceneMsg?.data) ?? null,
  );
  // world→ego transform, applied (inverted) to the world-frame map geometry.
  const egoPose = useStableByKey(egoMsg?.logTimeMs, () =>
    egoMsg?.render?.pose ?? asPose3D(egoMsg?.data) ?? null,
  );

  const [decoded, setDecoded] = useState<Float32Array | null>(null);
  useEffect(() => {
    if (!dracoBytes) {
      setDecoded(null);
      return;
    }
    let cancelled = false;
    decodeDracoPointCloud(dracoBytes)
      .then((result) => {
        if (!cancelled) setDecoded(result);
      })
      .catch(() => {
        if (!cancelled) setDecoded(null);
      });
    return () => {
      cancelled = true;
    };
  }, [dracoBytes]);

  const cloudPoints = points ?? decoded;

  return (
    <div className="threed-canvas-wrap">
      <Canvas camera={{ position: [-9, 12, 16], fov: 50, near: 0.1, far: 2000 }} dpr={[1, 2]}>
        <color attach="background" args={['#f3efe6']} />
        <ambientLight intensity={0.85} />
        <directionalLight position={[10, 20, 10]} intensity={0.7} />
        <gridHelper args={[100, 100, '#9ca3af', '#dcd7cc']} />
        <group rotation={DATA_TO_THREE}>
          {cloudPoints ? <PointCloud points={cloudPoints} /> : null}
          {mapLines && mapLines.length > 0 && egoPose ? (
            <LaneLines lines={mapLines} egoPose={egoPose} />
          ) : null}
          {lines && lines.length > 0 ? <Trajectory lines={lines} /> : null}
          {boxes && boxes.length > 0 ? <Boxes boxes={boxes} /> : null}
          {model?.url ? (
            <ModelErrorBoundary
              fallback={
                carPose ? (
                  <Suspense fallback={null}>
                    <EgoCarModel pose={carPose} />
                  </Suspense>
                ) : null
              }
            >
              <Suspense fallback={null}>
                <ProvidedModel url={model.url} pose={model.pose} scale={model.scale} />
              </Suspense>
            </ModelErrorBoundary>
          ) : carPose ? (
            <Suspense fallback={null}>
              <EgoCarModel pose={carPose} />
            </Suspense>
          ) : null}
        </group>
        <Controls />
      </Canvas>
    </div>
  );
}
