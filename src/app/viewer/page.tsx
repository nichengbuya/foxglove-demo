'use client';

import {
  parseMcapSummary,
  type McapMessagePoint,
  type McapViewerData,
  type McapViewerTopic,
} from '@/lib/mcap-browser';
import {
  asCompressedImage,
  asCompressedVideo,
  asFrameIds,
  isWorldFrame,
  videoFrameIsKeyframe,
} from '@/lib/foxglove';
import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { McapWorkerClient, type WindowOpenResult } from '@/lib/mcap-worker-client';
import type { WorkerSource } from '@/lib/mcap-worker-types';

const DEFAULT_FILE_URL = '/samples/example-023-av-argo-2.mcap';
const MEGA_FILE_URL = '/samples/nuscenes-mega.mcap';
const WINDOW_HALF_MS = 2000; // initial/seek window: small so playback starts fast
// Double-buffering prefetch: while playing, load the next segment ahead of the
// buffered edge before the playhead reaches it, and trim old frames behind.
const PREFETCH_SEGMENT_MS = 2000; // how much to pull forward per prefetch
const PREFETCH_TRIGGER_MS = 1200; // prefetch when the playhead is this close to the edge
const KEEP_BEHIND_MS = 3000; // keep this much already-played data for back-scrubbing

// three.js panel is client-only (WebGL), so load it without SSR.
const PointCloudPanel = dynamic(() => import('./PointCloudPanel'), { ssr: false });
const VideoView = dynamic(() => import('./VideoView'), { ssr: false });

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const time = new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);

  return `${time}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

type PanelMode = 'pointcloud' | 'image' | 'cameras' | 'raw';

const VIEWER_LAYOUT_KEY = 'mcap-viewer-layout-v3';

/** Cheap topic detection by schema name — avoids decoding every message. */
function schemaMatches(schemaName: string | undefined, needle: string): boolean {
  return !!schemaName && schemaName.toLowerCase().includes(needle.toLowerCase());
}

/**
 * Value to show in the Raw inspector. In-memory mode has the decoded `.data`;
 * windowed mode only ships a compact `rawText` preview (the full payload stays
 * in the worker), so parse that back into a tree.
 */
function rawInspectValue(message: McapMessagePoint): unknown {
  if (message.data !== undefined) return message.data;
  try {
    return JSON.parse(message.rawText);
  } catch {
    return message.rawText;
  }
}

/** Index of the last message whose logTime is at or before `timeMs` (0 if none). */
function indexAtTime(messages: McapMessagePoint[], timeMs: number): number {
  let index = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].logTimeMs <= timeMs) {
      index = i;
    } else {
      break;
    }
  }
  return index;
}

/** Render compressed image bytes via an object URL, revoking it on change. */
function ImageView({ bytes, format }: { bytes: Uint8Array; format: string }) {
  const [url, setUrl] = useState('');

  useEffect(() => {
    const copy = new Uint8Array(bytes);
    const blob = new Blob([copy], { type: `image/${format || 'jpeg'}` });
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [bytes, format]);

  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="image-frame" src={url} alt="camera frame" />;
}

const JSON_INDENT = 14;

/** A collapsible, type-coloured tree view of a decoded message value. */
function JsonNode({
  name,
  value,
  depth,
}: {
  name: string;
  value: unknown;
  depth: number;
}) {
  const [open, setOpen] = useState(depth < 2);
  const pad = { paddingLeft: depth * JSON_INDENT };

  // Binary blobs (image bytes, packed point data) — show type + length only.
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView & { length: number };
    const ctor = (value as object).constructor?.name ?? 'bytes';
    return (
      <div className="json-row" style={pad}>
        <span className="json-key">{name}</span>
        <span className="json-blob">{ctor}({view.length})</span>
      </div>
    );
  }

  if (Array.isArray(value)) {
    const items = value.slice(0, 200);
    return (
      <div>
        <button type="button" className="json-branch" style={pad} onClick={() => setOpen((o) => !o)}>
          <span className="json-toggle">{open ? '▾' : '▸'}</span>
          <span className="json-key">{name}</span>
          <span className="json-preview">[{value.length}]</span>
        </button>
        {open
          ? items.map((item, index) => (
              <JsonNode key={index} name={String(index)} value={item} depth={depth + 1} />
            ))
          : null}
        {open && value.length > items.length ? (
          <div className="json-row" style={{ paddingLeft: (depth + 1) * JSON_INDENT }}>
            <span className="json-null">… {value.length - items.length} more</span>
          </div>
        ) : null}
      </div>
    );
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    return (
      <div>
        <button type="button" className="json-branch" style={pad} onClick={() => setOpen((o) => !o)}>
          <span className="json-toggle">{open ? '▾' : '▸'}</span>
          <span className="json-key">{name}</span>
          <span className="json-preview">{`{${entries.length}}`}</span>
        </button>
        {open
          ? entries.map(([key, val]) => (
              <JsonNode key={key} name={key} value={val} depth={depth + 1} />
            ))
          : null}
      </div>
    );
  }

  // primitive leaf
  let cls = 'json-null';
  let text = 'null';
  if (typeof value === 'string') {
    cls = 'json-string';
    text = `"${value.length > 120 ? value.slice(0, 120) + '…' : value}"`;
  } else if (typeof value === 'number' || typeof value === 'bigint') {
    cls = 'json-number';
    text = String(value);
  } else if (typeof value === 'boolean') {
    cls = 'json-bool';
    text = String(value);
  } else if (value != null) {
    text = String(value);
  }

  return (
    <div className="json-row" style={pad}>
      <span className="json-key">{name}</span>
      <span className={cls}>{text}</span>
    </div>
  );
}

export default function ViewerPage() {
  const [summary, setSummary] = useState<McapViewerData | null>(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [error, setError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [isLoadingDefault, setIsLoadingDefault] = useState(true);
  const [selectedTopicId, setSelectedTopicId] = useState<number | null>(null);
  const [playheadMs, setPlayheadMs] = useState(0);
  // Buffered range that is fully loaded + decoded and ready to play (windowed
  // mode). Mirrors loadedWindow but as state so the timeline can render it.
  const [loadedRange, setLoadedRange] = useState<{ min: number; max: number } | null>(null);
  const [leftPanelMode, setLeftPanelMode] = useState<PanelMode>('pointcloud');
  const [rightPanelMode, setRightPanelMode] = useState<PanelMode>('image');
  const [topicQuery, setTopicQuery] = useState('');
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loopPlayback, setLoopPlayback] = useState(true);
  // Resizable layout: draggable column widths for the sidebar / right panel.
  const [sidebarW, setSidebarW] = useState(240);
  const [rightW, setRightW] = useState(360);

  // Windowed (streaming) mode: for large files we only load the chunks around
  // the playhead instead of the whole file.
  const [windowRange, setWindowRange] = useState<{ min: number; max: number } | null>(null);
  const windowCtx = useRef<{ client: McapWorkerClient; meta: WindowOpenResult } | null>(null);
  const loadedWindow = useRef<{ min: number; max: number } | null>(null);
  // Currently loaded frames per topic (the rolling double-buffer contents).
  const windowData = useRef<Map<number, McapMessagePoint[]>>(new Map());
  // "Latched" last-known message per topic. Some topics publish only once
  // (e.g. /markers/car, /semantic_map); once the rolling window scrolls past
  // them they'd vanish, so we remember the newest one we've loaded and fall
  // back to it whenever the current window has no message for that topic.
  const latched = useRef<Map<number, McapMessagePoint>>(new Map());
  const windowBusy = useRef(false);
  // Latest playhead, readable from timers/callbacks without re-subscribing.
  const playheadRef = useRef(0);

  const selectedTopic = useMemo<McapViewerTopic | null>(() => {
    if (!summary || summary.topics.length === 0) return null;
    if (selectedTopicId == null) return summary.topics[0];
    return summary.topics.find((topic) => topic.id === selectedTopicId) ?? summary.topics[0];
  }, [selectedTopicId, summary]);

  // Global time range. In windowed mode it comes from the index (full span);
  // otherwise it's derived from the fully-loaded messages.
  const timeRange = useMemo(() => {
    if (windowRange) return windowRange;
    if (!summary) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const topic of summary.topics) {
      for (const message of topic.messages) {
        if (message.logTimeMs < min) min = message.logTimeMs;
        if (message.logTimeMs > max) max = message.logTimeMs;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
    return { min, max };
  }, [summary, windowRange]);

  // Active message per topic is derived from the shared playhead time.
  const selectedMessageIndex = useMemo(() => {
    if (!selectedTopic || selectedTopic.messages.length === 0) return 0;
    return indexAtTime(selectedTopic.messages, playheadMs);
  }, [selectedTopic, playheadMs]);

  const filteredTopics = useMemo(() => {
    if (!summary) return [];
    const query = topicQuery.trim().toLowerCase();
    if (!query) return summary.topics;

    return summary.topics.filter((topic) => {
      return (
        topic.topic.toLowerCase().includes(query) ||
        topic.messageEncoding.toLowerCase().includes(query) ||
        topic.schemaName?.toLowerCase().includes(query)
      );
    });
  }, [summary, topicQuery]);

  const selectedMessage = useMemo<McapMessagePoint | null>(() => {
    if (!selectedTopic || selectedTopic.messages.length === 0) return null;
    return selectedTopic.messages[Math.min(selectedMessageIndex, selectedTopic.messages.length - 1)];
  }, [selectedMessageIndex, selectedTopic]);

  const handleParsedData = (nextSummary: McapViewerData, fileName: string) => {
    // Full (in-memory) mode — tear down any windowed worker.
    windowCtx.current?.client.terminate();
    windowCtx.current = null;
    loadedWindow.current = null;
    windowData.current = new Map();
    latched.current = new Map();
    setLoadedRange(null);
    setWindowRange(null);
    setSelectedFileName(fileName);
    setSummary(nextSummary);
    setSelectedTopicId(nextSummary.topics[0]?.id ?? null);
    setIsPlaying(false);
  };

  // Build a summary object whose messages are just the current window's, so all
  // existing panels work unchanged in windowed mode.
  const buildWindowSummary = (
    meta: WindowOpenResult,
    byTopic: Map<number, McapMessagePoint[]>,
  ): McapViewerData => {
    const topics: McapViewerTopic[] = meta.topics.map((t) => {
      // Fall back to the latched (last-known) message for topics that publish
      // once and would otherwise disappear as the window rolls forward.
      const windowMsgs = byTopic.get(t.id) ?? [];
      const msgs =
        windowMsgs.length > 0 ? windowMsgs : latched.current.has(t.id)
          ? [latched.current.get(t.id)!]
          : [];
      return {
        id: t.id,
        schemaId: t.schemaId,
        topic: t.topic,
        messageEncoding: t.messageEncoding,
        metadata: {},
        messageCount: msgs.length,
        schemaName: t.schemaName,
        schemaEncoding: t.schemaEncoding,
        messages: msgs,
      };
    });
    return {
      profile: '',
      library: '',
      schemaCount: meta.schemaCount,
      channelCount: meta.topics.length,
      messageCount: topics.reduce((a, t) => a + t.messages.length, 0),
      chunkCount: meta.chunkCount,
      hasChunks: true,
      fileSize: meta.fileSize,
      schemas: [],
      warnings: [],
      topics,
    };
  };

  // Full (re)load centered on a time — used for opening and for seeks/jumps.
  const refreshWindow = useCallback(async (centerMs: number) => {
    const ctx = windowCtx.current;
    if (!ctx || !ctx.meta.timeRange || windowBusy.current) return;
    windowBusy.current = true;
    try {
      const t0 = Math.max(ctx.meta.timeRange.min, centerMs - WINDOW_HALF_MS);
      const t1 = Math.min(ctx.meta.timeRange.max, centerMs + WINDOW_HALF_MS);
      const byTopic = await ctx.client.loadWindow(t0, t1);
      for (const [id, msgs] of byTopic) {
        if (msgs.length) latched.current.set(id, msgs[msgs.length - 1]);
      }
      windowData.current = byTopic;
      loadedWindow.current = { min: t0, max: t1 };
      setLoadedRange({ min: t0, max: t1 });
      setSummary(buildWindowSummary(ctx.meta, byTopic));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : '窗口加载失败。');
    } finally {
      windowBusy.current = false;
    }
  }, []);

  // Double-buffering prefetch: pull the next segment beyond the buffered edge
  // and merge it into the rolling buffer, trimming already-played frames. This
  // keeps the buffered edge ahead of the playhead during continuous playback.
  const prefetchForward = useCallback(async (playhead: number) => {
    const ctx = windowCtx.current;
    const lw = loadedWindow.current;
    if (!ctx || !ctx.meta.timeRange || !lw || windowBusy.current) return;
    if (lw.max >= ctx.meta.timeRange.max) return; // nothing more to load
    windowBusy.current = true;
    try {
      const from = lw.max + 1;
      const to = Math.min(ctx.meta.timeRange.max, lw.max + PREFETCH_SEGMENT_MS);
      const next = await ctx.client.loadWindow(from, to);
      for (const [id, msgs] of next) {
        if (msgs.length) latched.current.set(id, msgs[msgs.length - 1]);
      }

      const trimBefore = Math.max(lw.min, playhead - KEEP_BEHIND_MS);
      const merged = new Map<number, McapMessagePoint[]>();
      const ids = new Set<number>([...windowData.current.keys(), ...next.keys()]);
      for (const id of ids) {
        const prevMsgs = windowData.current.get(id) ?? [];
        const nextMsgs = next.get(id) ?? [];
        const combined = prevMsgs.concat(nextMsgs).filter((m) => m.logTimeMs >= trimBefore);
        merged.set(id, combined);
      }
      windowData.current = merged;
      loadedWindow.current = { min: trimBefore, max: to };
      setLoadedRange({ min: trimBefore, max: to });
      setSummary(buildWindowSummary(ctx.meta, merged));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : '预取失败。');
    } finally {
      windowBusy.current = false;
    }
  }, []);

  const openWindowed = async (source: WorkerSource, fileName: string) => {
    try {
      setError('');
      setIsLoadingDefault(true);
      windowCtx.current?.client.terminate();
      // Terminating rejects any in-flight load; make sure the busy flag can't
      // stay stuck (which would block this file's initial window load).
      windowBusy.current = false;
      const client = new McapWorkerClient();
      const meta = await client.open(source);
      if (!meta.timeRange) {
        client.terminate();
        throw new Error('文件没有索引/时间信息,无法流式打开。');
      }
      windowCtx.current = { client, meta };
      loadedWindow.current = null;
      windowData.current = new Map();
      latched.current = new Map();
      setLoadedRange(null);
      setSelectedFileName(fileName);
      setWindowRange(meta.timeRange);
      setSelectedTopicId(meta.topics[0]?.id ?? null);
      setIsPlaying(false);
      setSummary(buildWindowSummary(meta, new Map()));
      setPlayheadMs(meta.timeRange.min);
      await refreshWindow(meta.timeRange.min);
    } catch (nextError) {
      windowCtx.current = null;
      setWindowRange(null);
      setError(nextError instanceof Error ? nextError.message : '流式打开失败。');
    } finally {
      setIsLoadingDefault(false);
    }
  };

  const handleFile = async (file: File) => {
    setError('');
    // Large files → windowed streaming (worker + Blob.slice), never all in RAM.
    if (file.size > 50 * 1024 * 1024) {
      await openWindowed({ kind: 'blob', file }, file.name);
      return;
    }
    try {
      const arrayBuffer = await file.arrayBuffer();
      const nextSummary = parseMcapSummary(arrayBuffer);
      handleParsedData(nextSummary, file.name);
    } catch (nextError) {
      setSummary(null);
      setSelectedTopicId(null);
      setIsPlaying(false);
      setError(nextError instanceof Error ? nextError.message : '解析 MCAP 文件失败。');
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    try {
      const raw = window.localStorage.getItem(VIEWER_LAYOUT_KEY);
      if (!raw) return;

      const saved = JSON.parse(raw) as {
        leftPanelMode?: PanelMode;
        rightPanelMode?: PanelMode;
        playbackRate?: number;
        loopPlayback?: boolean;
        sidebarW?: number;
        rightW?: number;
      };

      if (saved.leftPanelMode) setLeftPanelMode(saved.leftPanelMode);
      if (saved.rightPanelMode) setRightPanelMode(saved.rightPanelMode);
      if (typeof saved.playbackRate === 'number') setPlaybackRate(saved.playbackRate);
      if (typeof saved.loopPlayback === 'boolean') setLoopPlayback(saved.loopPlayback);
      if (typeof saved.sidebarW === 'number') setSidebarW(saved.sidebarW);
      if (typeof saved.rightW === 'number') setRightW(saved.rightW);
    } catch {
      window.localStorage.removeItem(VIEWER_LAYOUT_KEY);
    }
  }, []);

  useEffect(() => {
    // Default recording: the Argoverse2 example. It's 200MB+, so it always goes
    // through the windowed streaming path (never parsed fully into memory).
    void openWindowed({ kind: 'http', url: DEFAULT_FILE_URL }, 'example-023-av-argo-2.mcap');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!timeRange) return;
    setPlayheadMs(timeRange.min);
  }, [timeRange]);

  // Keep the playhead inside the file's time range. A playhead outside it can
  // never be "covered" by a loaded window (windows are clamped to the range),
  // which would leave the buffering gate stuck forever.
  useEffect(() => {
    if (!timeRange) return;
    if (playheadMs < timeRange.min) setPlayheadMs(timeRange.min);
    else if (playheadMs > timeRange.max) setPlayheadMs(timeRange.max);
  }, [playheadMs, timeRange]);

  // Tear down the window worker when the viewer unmounts.
  useEffect(() => {
    return () => {
      windowCtx.current?.client.terminate();
      windowCtx.current = null;
    };
  }, []);

  // Windowed mode: keep the rolling buffer aligned with the playhead.
  //  • Playhead outside the loaded window (a seek/jump) → full reload.
  //  • Playhead nearing the buffered edge during playback → prefetch forward.
  // Driven both by playhead changes (responsive) AND a slow interval, so a load
  // that couldn't run (busy) is always retried even while the playhead is
  // frozen waiting on data — otherwise buffering could get stuck forever.
  const maintainWindow = useCallback(() => {
    const ctx = windowCtx.current;
    if (!ctx || !ctx.meta.timeRange || windowBusy.current) return;
    const range = ctx.meta.timeRange;
    // Clamp: a request centred outside the file range yields a window that can
    // never cover the playhead.
    const playhead = Math.min(Math.max(playheadRef.current, range.min), range.max);
    const lw = loadedWindow.current;
    if (!lw || playhead < lw.min || playhead > lw.max) {
      void refreshWindow(playhead);
    } else if (lw.max < range.max && playhead > lw.max - PREFETCH_TRIGGER_MS) {
      void prefetchForward(playhead);
    }
  }, [refreshWindow, prefetchForward]);

  useEffect(() => {
    playheadRef.current = playheadMs;
    maintainWindow();
  }, [playheadMs, maintainWindow]);

  useEffect(() => {
    if (!windowRange) return;
    const id = window.setInterval(maintainWindow, 150);
    return () => window.clearInterval(id);
  }, [windowRange, maintainWindow]);

  // Kick a load the moment playback starts, so the first press never waits on
  // the interval to notice a missing window.
  useEffect(() => {
    if (isPlaying) maintainWindow();
  }, [isPlaying, maintainWindow]);

  useEffect(() => {
    if (!isPlaying || !timeRange || timeRange.max <= timeRange.min) return;

    let raf = 0;
    let last = performance.now();
    const span = timeRange.max - timeRange.min;

    const tick = (now: number) => {
      // Advance by the REAL elapsed wall-clock time, not an assumed step.
      // Clamp the delta so returning from a background tab (where rAF is
      // paused) doesn't cause a huge jump.
      const deltaMs = Math.min(now - last, 250);
      last = now;

      setPlayheadMs((current) => {
        // Guard: a playhead outside the file's range can never be covered by a
        // window (which is clamped to the range), which used to deadlock the
        // buffering gate. Snap it back in first.
        if (current < timeRange.min) return timeRange.min;
        if (current > timeRange.max) return timeRange.max;
        const next = current + deltaMs * playbackRate;
        // Windowed mode: only advance through data that's actually buffered.
        //  • Nothing loaded yet, or the playhead jumped/looped outside the
        //    loaded range (e.g. replaying from the start after the head was
        //    trimmed) → hold here until the reload lands.
        //  • Caught up to the forward edge with more file left → hold too.
        // The buffering indicator explains the wait in each case.
        if (windowCtx.current) {
          const lw = loadedWindow.current;
          if (!lw) return current;
          if (current < lw.min || current > lw.max) return current;
          if (lw.max < timeRange.max && next > lw.max) return lw.max;
        }
        if (next < timeRange.max) {
          return next;
        }
        if (loopPlayback) {
          // Carry the overflow past the end back to the start for smooth looping.
          return timeRange.min + ((next - timeRange.min) % span);
        }
        setIsPlaying(false);
        return timeRange.max;
      });

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, loopPlayback, playbackRate, timeRange]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    window.localStorage.setItem(
      VIEWER_LAYOUT_KEY,
      JSON.stringify({
        leftPanelMode,
        rightPanelMode,
        playbackRate,
        loopPlayback,
        sidebarW,
        rightW,
      }),
    );
  }, [leftPanelMode, rightPanelMode, playbackRate, loopPlayback, sidebarW, rightW]);

  const seekToTime = (timeMs: number) => {
    setIsPlaying(false);
    setPlayheadMs(timeMs);
  };

  const seekToIndex = (index: number) => {
    if (!selectedTopic || selectedTopic.messages.length === 0) return;
    const clamped = Math.max(0, Math.min(index, selectedTopic.messages.length - 1));
    seekToTime(selectedTopic.messages[clamped].logTimeMs);
  };

  // Timeline buffer visualisation + stall detection (windowed mode only).
  const isWindowed = windowRange != null;
  const timeSpan = timeRange ? timeRange.max - timeRange.min : 0;
  const timePct = (t: number) =>
    timeRange && timeSpan > 0 ? ((t - timeRange.min) / timeSpan) * 100 : 0;
  const bufferStartPct = loadedRange ? Math.max(0, timePct(loadedRange.min)) : 0;
  const bufferEndPct = loadedRange ? Math.min(100, timePct(loadedRange.max)) : 0;
  const playheadPct = timePct(playheadMs);
  // Buffering: playing in windowed mode but the playhead isn't sitting on
  // ready data — either nothing is loaded, the playhead jumped/looped outside
  // the loaded range, or it caught up to the forward edge with more to load.
  const covered =
    !!loadedRange && playheadMs >= loadedRange.min && playheadMs <= loadedRange.max;
  const atForwardEdge =
    !!loadedRange &&
    !!timeRange &&
    loadedRange.max < timeRange.max &&
    playheadMs >= loadedRange.max - 1;
  const buffering = isPlaying && isWindowed && (!loadedRange || !covered || atForwardEdge);

  // Drag a column divider to resize the sidebar / right panel; the center panel
  // takes the remaining space. Widths are clamped and persisted.
  const startColumnResize = (which: 'sidebar' | 'right', event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startSidebar = sidebarW;
    const startRight = rightW;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (which === 'sidebar') {
        setSidebarW(Math.max(160, Math.min(520, startSidebar + dx)));
      } else {
        setRightW(Math.max(220, Math.min(820, startRight - dx)));
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.style.userSelect = '';
    };
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // A camera topic is either CompressedImage (JPEG/PNG) or CompressedVideo (H.264…).
  const isCameraTopic = (topic: McapViewerTopic) =>
    schemaMatches(topic.schemaName, 'CompressedImage') ||
    schemaMatches(topic.schemaName, 'CompressedVideo');

  // Render the current frame of one camera topic (image → <img>, video → WebCodecs canvas).
  const renderCamera = (topic: McapViewerTopic) => {
    if (schemaMatches(topic.schemaName, 'CompressedVideo')) {
      const frames: { timeMs: number; bytes: Uint8Array; keyframe: boolean }[] = [];
      let fmt = 'h264';
      for (const m of topic.messages) {
        let v = m.render?.video ?? null;
        if (!v) {
          const cv = asCompressedVideo(m.data);
          if (cv) v = { bytes: cv.bytes, format: cv.format, keyframe: videoFrameIsKeyframe(cv.bytes, cv.format) };
        }
        if (v) {
          frames.push({ timeMs: m.logTimeMs, bytes: v.bytes, keyframe: v.keyframe });
          fmt = v.format;
        }
      }
      if (frames.length === 0) return <div className="camera-cell-empty">无帧</div>;
      return <VideoView frames={frames} format={fmt} timeMs={playheadMs} />;
    }
    const message = topic.messages[indexAtTime(topic.messages, playheadMs)];
    const image = message ? message.render?.image ?? asCompressedImage(message.data) : null;
    return image ? (
      <ImageView bytes={image.bytes} format={image.format} />
    ) : (
      <div className="camera-cell-empty">无帧</div>
    );
  };

  const renderPanel = (mode: PanelMode) => {
    if (mode === 'image') {
      const imageTopic =
        selectedTopic && isCameraTopic(selectedTopic)
          ? selectedTopic
          : (summary?.topics ?? []).find(isCameraTopic) ?? null;

      if (!imageTopic) {
        return <p className="empty-text">这个文件里没有相机（CompressedImage / CompressedVideo）topic。</p>;
      }
      return (
        <div className="image-wrap">
          <div className="camera-cell camera-cell-single">{renderCamera(imageTopic)}</div>
          <div className="trajectory-meta">
            <span>{imageTopic.topic}</span>
            <span>{schemaMatches(imageTopic.schemaName, 'CompressedVideo') ? 'video' : 'image'}</span>
          </div>
        </div>
      );
    }

    if (mode === 'cameras') {
      const camTopics = (summary?.topics ?? []).filter(isCameraTopic);
      if (camTopics.length === 0) {
        return <p className="empty-text">这个文件里没有相机 topic。</p>;
      }
      return (
        <div className="camera-grid">
          {camTopics.map((topic) => (
            <div className="camera-cell" key={topic.id}>
              {renderCamera(topic)}
              <span className="camera-cell-label">{topic.topic}</span>
            </div>
          ))}
        </div>
      );
    }

    if (mode === 'pointcloud') {
      // Topic detection is by schema name only (cheap) — never decode every
      // message on each 60fps render. Decoding of the *current* frame happens
      // inside PointCloudPanel, memoized by message-data identity.
      const cloudTopic =
        (selectedTopic && schemaMatches(selectedTopic.schemaName, 'PointCloud')
          ? selectedTopic
          : summary?.topics.find((topic) => schemaMatches(topic.schemaName, 'PointCloud'))) ?? null;

      const sceneTopics = (summary?.topics ?? []).filter((topic) =>
        schemaMatches(topic.schemaName, 'SceneUpdate'),
      );
      // Boxes/labels come from an annotations-style scene topic; the ego car
      // model comes from a "car" scene topic (ModelPrimitive) when present; the
      // lane/semantic map is a scene topic authored in the WORLD frame.
      const mapTopic = sceneTopics.find((t) => /map|lane|semantic/i.test(t.topic)) ?? null;
      const boxTopic =
        sceneTopics.find(
          (t) => !/car|ego|vehicle/i.test(t.topic) && t.id !== mapTopic?.id,
        ) ?? sceneTopics.find((t) => t.id !== mapTopic?.id) ?? null;
      const modelTopic = sceneTopics.find((t) => /car|ego|vehicle/i.test(t.topic)) ?? null;

      const poseTopic =
        summary?.topics.find(
          (topic) =>
            schemaMatches(topic.schemaName, 'FrameTransform') ||
            schemaMatches(topic.schemaName, 'PoseStamped') ||
            schemaMatches(topic.schemaName, 'Pose'),
        ) ?? null;

      if (!cloudTopic && sceneTopics.length === 0) {
        return <p className="empty-text">这个文件里没有点云 / 3D 包围框数据。</p>;
      }

      const cloudMessage = cloudTopic
        ? cloudTopic.messages[indexAtTime(cloudTopic.messages, playheadMs)]
        : null;
      const boxMessage = boxTopic
        ? boxTopic.messages[indexAtTime(boxTopic.messages, playheadMs)]
        : null;
      const modelMessage = modelTopic
        ? modelTopic.messages[indexAtTime(modelTopic.messages, playheadMs)]
        : null;
      const mapMessage = mapTopic
        ? mapTopic.messages[indexAtTime(mapTopic.messages, playheadMs)]
        : null;
      const poseMessage = poseTopic
        ? poseTopic.messages[indexAtTime(poseTopic.messages, playheadMs)]
        : null;
      // The tf topic carries a whole tree (world→ego plus sensor extrinsics);
      // pick the latest world→ego transform so world-frame geometry (the lane
      // map) can be brought into the ego frame.
      const egoMessage = (() => {
        const msgs = poseTopic?.messages ?? [];
        if (msgs.length === 0) return null;
        const start = Math.min(indexAtTime(msgs, playheadMs), msgs.length - 1);
        for (let i = start; i >= 0; i -= 1) {
          const m = msgs[i];
          if (!m || m.logTimeMs > playheadMs) continue;
          const frames = m.render?.transform ?? asFrameIds(m.data) ?? null;
          if (frames && isWorldFrame(frames.parent)) return m;
        }
        return null;
      })();

      return (
        <div className="threed-wrap">
          <PointCloudPanel
            cloudMsg={cloudMessage}
            poseMsg={poseMessage}
            sceneMsg={boxMessage}
            modelMsg={modelMessage}
            mapSceneMsg={mapMessage}
            egoMsg={egoMessage}
          />
          <div className="trajectory-meta">
            <span>{cloudTopic?.topic ?? '无点云'}</span>
            <span>{boxTopic?.topic ?? '无场景'}</span>
            <span>{mapTopic ? `地图 ${mapTopic.topic}` : '无地图'}</span>
          </div>
        </div>
      );
    }

    // raw — structured inspector of the current message
    if (!selectedTopic) {
      return <p className="empty-text">选择一个 topic 查看其消息结构。</p>;
    }
    const label = selectedTopic.schemaName?.split('/').pop() ?? 'message';
    return (
      <div className="raw-inspect">
        <div className="raw-inspect-head">
          <div>
            <p className="topic-name">{selectedTopic.topic}</p>
            <p className="topic-meta">
              {selectedTopic.schemaName ?? '—'} · {selectedTopic.messageEncoding}
            </p>
          </div>
          <span className="panel-chip">
            {selectedTopic.messages.length
              ? `#${selectedMessageIndex + 1}/${selectedTopic.messages.length}`
              : '0'}
          </span>
        </div>
        {selectedMessage ? (
          <>
            <p className="raw-inspect-time">
              {formatTimestamp(selectedMessage.logTimeMs)} · seq {selectedMessage.sequence}
            </p>
            <div className="json-tree">
              <JsonNode name={label} value={rawInspectValue(selectedMessage)} depth={0} />
            </div>
          </>
        ) : (
          <p className="empty-text">当前时刻还没有消息。</p>
        )}
      </div>
    );
  };

  const renderPanelSelector = (
    mode: PanelMode,
    setMode: (mode: PanelMode) => void,
  ) => (
    <article className="viewer-panel stage-panel">
      <div className="panel-tabs">
        {([
          ['pointcloud', '3D'],
          ['image', 'Image'],
          ['cameras', 'Cameras'],
          ['raw', 'Raw'],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`panel-tab ${mode === value ? 'panel-tab-active' : ''}`}
            onClick={() => setMode(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {renderPanel(mode)}
    </article>
  );

  return (
    <main
      className={`viewer-fullscreen ${isDragging ? 'app-dragging' : ''}`}
      onDragEnter={(event) => {
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(event) => {
        event.preventDefault();
        if (event.currentTarget === event.target) {
          setIsDragging(false);
        }
      }}
      onDrop={async (event) => {
        event.preventDefault();
        setIsDragging(false);
        const file = event.dataTransfer.files[0];
        if (file) {
          await handleFile(file);
        }
      }}
    >
      <div
        className="stage-row"
        style={{
          gridTemplateColumns: `${sidebarW}px 6px minmax(0, 1fr) 6px ${rightW}px`,
        }}
      >
        <aside className="viewer-panel stage-cell side-column">
          <div className="side-head">
            <h2>Topics</h2>
            <div className="side-head-actions">
              <label className="mini-button">
                打开
                <input
                  type="file"
                  accept=".mcap,application/octet-stream"
                  className="sr-only"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (file) {
                      await handleFile(file);
                    }
                  }}
                />
              </label>
              <button
                className="mini-button"
                type="button"
                onClick={async () => {
                  setSummary(null);
                  setSelectedFileName('');
                  setError('');
                  setIsLoadingDefault(true);

                  try {
                    const response = await fetch('/samples/nuscenes-scene0.mcap');
                    if (!response.ok) {
                      throw new Error(`加载默认样例失败: ${response.status}`);
                    }

                    const arrayBuffer = await response.arrayBuffer();
                    const nextSummary = parseMcapSummary(arrayBuffer);
                    handleParsedData(nextSummary, 'nuscenes-scene0.mcap');
                  } catch (nextError) {
                    setError(nextError instanceof Error ? nextError.message : '加载默认样例失败。');
                  } finally {
                    setIsLoadingDefault(false);
                  }
                }}
              >
                示例
              </button>
              <button
                className="mini-button"
                type="button"
                onClick={async () => {
                  setSummary(null);
                  try {
                    await openWindowed(
                      { kind: 'http', url: MEGA_FILE_URL },
                      'nuscenes-mega.mcap (HTTP Range)',
                    );
                  } catch (nextError) {
                    setError(nextError instanceof Error ? nextError.message : '大文件加载失败。');
                  }
                }}
              >
                大文件
              </button>
            </div>
          </div>

          {selectedFileName ? <p className="side-file">{selectedFileName}</p> : null}
          {isLoadingDefault ? <p className="panel-note">加载中…</p> : null}
          {error ? <p className="error-text">{error}</p> : null}
          {summary?.warnings.map((warning) => (
            <p className="warning-text" key={warning}>
              {warning}
            </p>
          ))}

          <div className="topic-search-wrap">
            <input
              className="topic-search-input"
              type="search"
              placeholder="搜索 topic"
              value={topicQuery}
              onChange={(event) => setTopicQuery(event.target.value)}
            />
          </div>

          {summary && filteredTopics.length > 0 ? (
            <div className="topic-list">
              {filteredTopics.map((topic) => (
                <button
                  className={`topic-row topic-button ${
                    selectedTopic?.id === topic.id ? 'topic-row-active' : ''
                  }`}
                  key={topic.id}
                  type="button"
                  onClick={() => setSelectedTopicId(topic.id)}
                >
                  <div>
                    <p className="topic-name">{topic.topic}</p>
                    <p className="topic-meta">
                      #{topic.id} · {topic.messageEncoding}
                    </p>
                  </div>
                  <strong className="topic-count">{topic.messageCount}</strong>
                </button>
              ))}
            </div>
          ) : summary && topicQuery ? (
            <p className="empty-text">没有匹配到 topic。</p>
          ) : (
            <p className="empty-text">拖入 .mcap 文件后显示 topic。</p>
          )}
        </aside>

        <div
          className="col-resizer"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={(e) => startColumnResize('sidebar', e)}
        />
        {renderPanelSelector(leftPanelMode, setLeftPanelMode)}
        <div
          className="col-resizer"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={(e) => startColumnResize('right', e)}
        />
        {renderPanelSelector(rightPanelMode, setRightPanelMode)}
      </div>

      <div className="timeline-bar">
        <div className="transport-mini">
          <button
            className="ghost-button transport-button"
            type="button"
            onClick={() => seekToIndex(selectedMessageIndex - 1)}
          >
            ‹
          </button>
          <button
            className="primary-button transport-button"
            type="button"
            // Can't start until the first window is actually decoded, otherwise
            // playback would begin with nothing to show.
            disabled={!timeRange || isLoadingDefault || (isWindowed && !loadedRange)}
            onClick={() => {
              if (timeRange && playheadMs >= timeRange.max && !loopPlayback) {
                setPlayheadMs(timeRange.min);
              }
              setIsPlaying((current) => !current);
            }}
          >
            {isLoadingDefault || (isWindowed && !loadedRange)
              ? '加载中'
              : isPlaying
                ? '暂停'
                : '播放'}
          </button>
          <button
            className="ghost-button transport-button"
            type="button"
            onClick={() => seekToIndex(selectedMessageIndex + 1)}
          >
            ›
          </button>
        </div>

        <div className="timeline-track">
          {isWindowed && loadedRange ? (
            <span
              className="timeline-buffered"
              style={{
                left: `${bufferStartPct}%`,
                width: `${Math.max(0, bufferEndPct - bufferStartPct)}%`,
              }}
            />
          ) : null}
          <span className="timeline-played" style={{ width: `${playheadPct}%` }} />
          <input
            className="timeline-range"
            type="range"
            min={timeRange?.min ?? 0}
            max={timeRange?.max ?? 0}
            step={1}
            value={Math.round(playheadMs)}
            onChange={(event) => seekToTime(Number(event.target.value))}
          />
        </div>

        {buffering ? <span className="timeline-buffering">缓冲中…</span> : null}
        {isWindowed ? (
          <span className="timeline-diag" title="窗口流式加载诊断">
            {loadedRange
              ? `缓冲 ${((loadedRange.min - (timeRange?.min ?? 0)) / 1000).toFixed(1)}–${(
                  (loadedRange.max - (timeRange?.min ?? 0)) / 1000
                ).toFixed(1)}s`
              : '缓冲 未加载'}
            {' · 播放 '}
            {(((playheadMs - (timeRange?.min ?? 0)) / 1000) || 0).toFixed(1)}s
            {error ? ` · 错误: ${error}` : ''}
          </span>
        ) : null}

        <span className="timeline-time">
          {timeRange ? `+${((playheadMs - timeRange.min) / 1000).toFixed(1)}s` : '--'}
          {' / '}
          {timeRange ? `${((timeRange.max - timeRange.min) / 1000).toFixed(1)}s` : '--'}
        </span>

        <select
          className="timeline-select"
          value={playbackRate}
          onChange={(event) => setPlaybackRate(Number(event.target.value))}
        >
          <option value={0.5}>0.5x</option>
          <option value={1}>1x</option>
          <option value={2}>2x</option>
          <option value={4}>4x</option>
        </select>

        <label className="toggle-control">
          <input
            checked={loopPlayback}
            type="checkbox"
            onChange={(event) => setLoopPlayback(event.target.checked)}
          />
          <span>循环</span>
        </label>
      </div>
    </main>
  );
}
