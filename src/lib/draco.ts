import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import type { BufferGeometry } from 'three';

let loader: DRACOLoader | null = null;

function getLoader(): DRACOLoader {
  if (!loader) {
    loader = new DRACOLoader();
    // Decoder wasm/js are copied into /public/draco (from three's bundled build).
    loader.setDecoderPath('/draco/');
    loader.setDecoderConfig({ type: 'wasm' });
  }
  return loader;
}

/**
 * Decode a Draco-compressed point cloud (foxglove.CompressedPointCloud) into
 * packed [x, y, z, ...] positions using three.js's DRACOLoader (runs the wasm
 * decoder in a worker). Resolves null if the buffer can't be decoded.
 */
export function decodeDracoPointCloud(bytes: Uint8Array): Promise<Float32Array | null> {
  const dracoLoader = getLoader();
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;

  return new Promise((resolve) => {
    dracoLoader.parse(
      buffer,
      (geometry: BufferGeometry) => {
        const position = geometry.getAttribute('position');
        if (!position) {
          geometry.dispose();
          resolve(null);
          return;
        }
        const out = new Float32Array(position.array.length);
        out.set(position.array as ArrayLike<number>);
        geometry.dispose();
        resolve(out);
      },
      () => resolve(null),
    );
  });
}
