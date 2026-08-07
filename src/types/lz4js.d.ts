declare module 'lz4js' {
  /** Decompress an LZ4 frame (as used by MCAP chunk compression). */
  export function decompress(data: Uint8Array): Uint8Array;
  export function compress(data: Uint8Array): Uint8Array;
}
