import type { ByteReader } from './mcap-index';

/** ByteReader backed by a local File/Blob — reads slices lazily from disk. */
export function createBlobReader(file: Blob): ByteReader {
  return {
    size: () => file.size,
    read: async (offset, length) => {
      const buf = await file.slice(offset, offset + length).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

/**
 * ByteReader backed by an HTTP endpoint using Range requests — the file stays
 * on the server (object store / static host); the browser only pulls the byte
 * ranges it needs. This is how a real remote MCAP data source works.
 */
export async function openHttpRangeReader(url: string): Promise<ByteReader> {
  // Discover total size via a 1-byte ranged request → Content-Range: bytes 0-0/TOTAL.
  const probe = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  if (!probe.ok && probe.status !== 206) {
    throw new Error(`无法打开远程文件: HTTP ${probe.status}`);
  }
  const contentRange = probe.headers.get('Content-Range');
  let size = 0;
  if (contentRange && contentRange.includes('/')) {
    size = Number(contentRange.split('/')[1]);
  } else {
    // Server ignored Range — fall back to Content-Length (whole body).
    size = Number(probe.headers.get('Content-Length') ?? 0);
  }
  if (!size) throw new Error('远程文件大小未知(服务器未返回 Content-Range)。');

  return {
    size: () => size,
    read: async (offset, length) => {
      const res = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      });
      if (!res.ok && res.status !== 206) {
        throw new Error(`Range 请求失败: HTTP ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
