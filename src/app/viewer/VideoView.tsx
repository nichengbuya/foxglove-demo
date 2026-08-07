'use client';

import { useEffect, useRef, useState } from 'react';

export type VideoFrameEntry = { timeMs: number; bytes: Uint8Array; keyframe: boolean };

type Props = {
  frames: VideoFrameEntry[]; // sorted ascending by timeMs
  format: string; // "h264" | "h265" | …
  timeMs: number; // playhead
};

/** Parse the SPS in an H.264 Annex-B frame to build an `avc1.PPCCLL` codec string. */
function parseAvcCodec(bytes: Uint8Array): string | null {
  const n = bytes.length;
  let i = 0;
  while (i + 4 < n) {
    const s3 = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1;
    const s4 = bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1;
    if (s3 || s4) {
      const h = i + (s4 ? 4 : 3);
      if ((bytes[h] & 0x1f) === 7 && h + 3 < n) {
        const profile = bytes[h + 1];
        const constraint = bytes[h + 2];
        const level = bytes[h + 3];
        const hex = (v: number) => v.toString(16).padStart(2, '0');
        return `avc1.${hex(profile)}${hex(constraint)}${hex(level)}`;
      }
      i = h;
    } else {
      i += 1;
    }
  }
  return null;
}

function codecString(frames: VideoFrameEntry[], format: string): string | null {
  if (/h265|hevc/i.test(format)) return 'hvc1.1.6.L120.90';
  const kf = frames.find((f) => f.keyframe);
  if (kf) {
    const parsed = parseAvcCodec(kf.bytes);
    if (parsed) return parsed;
  }
  return 'avc1.42E01E'; // baseline fallback
}

const lastIndexAtOrBefore = (frames: VideoFrameEntry[], t: number): number => {
  let idx = -1;
  for (let i = 0; i < frames.length; i += 1) {
    if (frames[i].timeMs <= t) idx = i;
    else break;
  }
  return idx;
};

/**
 * Decode a foxglove.CompressedVideo (H.264/H.265) stream to a canvas via
 * WebCodecs. Handles GOP seeking: to show the frame at the playhead it decodes
 * forward from the nearest preceding keyframe, resetting the decoder on seek.
 */
export default function VideoView({ frames, format, timeMs }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const startedRef = useRef(false); // has a keyframe-anchored decode begun?
  const fedUpToTimeRef = useRef<number>(-Infinity);
  const [error, setError] = useState<string | null>(null);

  const supported = typeof window !== 'undefined' && 'VideoDecoder' in window;

  useEffect(() => {
    return () => {
      try {
        decoderRef.current?.close();
      } catch {
        /* already closed */
      }
      decoderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!supported || error || frames.length === 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const draw = (frame: VideoFrame) => {
      if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
      if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
      ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
      frame.close();
    };

    // Create + configure a fresh decoder (used on first paint and on backward seek).
    const configureDecoder = (): VideoDecoder | null => {
      const codec = codecString(frames, format);
      if (!codec) {
        setError('无法确定视频编码');
        return null;
      }
      try {
        const dec = new VideoDecoder({
          output: draw,
          error: (e) => setError(String((e as Error).message ?? e)),
        });
        dec.configure({ codec, optimizeForLatency: true });
        decoderRef.current = dec;
        startedRef.current = false;
        fedUpToTimeRef.current = -Infinity;
        return dec;
      } catch {
        setError(`不支持的视频编码 (${format})`);
        return null;
      }
    };

    const resetDecoder = (): VideoDecoder | null => {
      try {
        if (decoderRef.current && decoderRef.current.state !== 'closed') {
          decoderRef.current.close();
        }
      } catch {
        /* ignore */
      }
      decoderRef.current = null;
      return configureDecoder();
    };

    const feed = (dec: VideoDecoder, list: VideoFrameEntry[]) => {
      for (const f of list) {
        try {
          dec.decode(
            new EncodedVideoChunk({
              type: f.keyframe ? 'key' : 'delta',
              timestamp: Math.round(f.timeMs * 1000),
              data: f.bytes,
            }),
          );
        } catch (e) {
          setError(String((e as Error).message ?? e));
          return;
        }
      }
    };

    const targetIdx = lastIndexAtOrBefore(frames, timeMs);
    if (targetIdx < 0) return;
    const targetTime = frames[targetIdx].timeMs;

    let dec = decoderRef.current;
    if (!dec || dec.state === 'closed') dec = configureDecoder();
    if (!dec) return;

    // Backward seek → the decoder can't go back, so start over from a keyframe.
    if (targetTime < fedUpToTimeRef.current) {
      dec = resetDecoder();
      if (!dec) return;
    }

    if (!startedRef.current) {
      // Anchor the first decode on the nearest keyframe at/before the target.
      let kfIdx = -1;
      for (let i = targetIdx; i >= 0; i -= 1) {
        if (frames[i].keyframe) {
          kfIdx = i;
          break;
        }
      }
      if (kfIdx < 0) return; // no keyframe in the window yet — wait for one
      feed(dec, frames.slice(kfIdx, targetIdx + 1));
      startedRef.current = true;
      fedUpToTimeRef.current = targetTime;
    } else if (targetTime > fedUpToTimeRef.current) {
      // Advance continuously — keyframes are fed inline as 'key' chunks, so we
      // never reset the decoder at GOP boundaries (that caused periodic stalls).
      const next = frames.filter(
        (f) => f.timeMs > fedUpToTimeRef.current && f.timeMs <= targetTime,
      );
      feed(dec, next);
      fedUpToTimeRef.current = targetTime;
    }
  }, [frames, timeMs, format, supported, error]);

  if (!supported) {
    return <div className="video-note">浏览器不支持 WebCodecs，无法解码视频（请用 Chrome/Edge）。</div>;
  }
  if (error) {
    return <div className="video-note">视频解码失败：{error}</div>;
  }
  return <canvas ref={canvasRef} className="image-frame" />;
}
