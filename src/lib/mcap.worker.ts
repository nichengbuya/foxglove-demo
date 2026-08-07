// MCAP window worker: owns the whole heavy pipeline (index parse → chunk fetch
// → decompress → message decode → render-ready extraction) off the main thread.
// The main thread only ever receives compact, transferable frames, so playback
// never stalls on decoding.

/// <reference lib="webworker" />

import { parseMcapIndex, type ByteReader, type McapIndex } from './mcap-index';
import { McapWindowReader } from './mcap-window';
import { createBlobReader, openHttpRangeReader } from './byte-reader';
import { classifyTopicKind, extractRenderPayload, renderPayloadTransferables } from './foxglove';
import type {
  WireMessage,
  WorkerRequest,
  WorkerSource,
  OpenResponse,
  WindowResponse,
} from './mcap-worker-types';

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let reader: ByteReader | null = null;
let index: McapIndex | null = null;
let win: McapWindowReader | null = null;
const kindByTopic = new Map<number, ReturnType<typeof classifyTopicKind>>();

async function handleOpen(id: number, source: WorkerSource) {
  try {
    reader =
      source.kind === 'blob' ? createBlobReader(source.file) : await openHttpRangeReader(source.url);
    index = await parseMcapIndex(reader);
    win = new McapWindowReader(reader, index, 64);
    kindByTopic.clear();
    for (const t of index.topics) kindByTopic.set(t.id, classifyTopicKind(t.schemaName));

    const response: OpenResponse = {
      type: 'open',
      id,
      ok: true,
      topics: index.topics,
      timeRange: index.timeRange,
      schemaCount: index.schemasById.size,
      chunkCount: index.chunks.length,
      fileSize: reader.size(),
    };
    ctx.postMessage(response);
  } catch (error) {
    const response: OpenResponse = {
      type: 'open',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    ctx.postMessage(response);
  }
}

async function handleWindow(id: number, t0: number, t1: number) {
  if (!win) {
    const response: WindowResponse = { type: 'window', id, ok: false, error: '文件尚未打开。' };
    ctx.postMessage(response);
    return;
  }
  try {
    const byTopicRaw = await win.loadWindow(t0, t1);
    const byTopic: Array<[number, WireMessage[]]> = [];
    const transfer: ArrayBuffer[] = [];

    for (const [channelId, messages] of byTopicRaw) {
      const kind = kindByTopic.get(channelId) ?? 'other';
      const wire: WireMessage[] = messages.map((m) => {
        const render = kind === 'other' ? null : extractRenderPayload(kind, m.data);
        if (render) transfer.push(...renderPayloadTransferables(render));
        return {
          channelId,
          logTimeMs: m.logTimeMs,
          rawText: m.rawText,
          render: render ?? undefined,
        };
      });
      byTopic.push([channelId, wire]);
    }

    const response: WindowResponse = { type: 'window', id, ok: true, t0, t1, byTopic };
    ctx.postMessage(response, transfer);
  } catch (error) {
    const response: WindowResponse = {
      type: 'window',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    ctx.postMessage(response);
  }
}

ctx.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'open') {
    void handleOpen(msg.id, msg.source);
  } else if (msg.type === 'window') {
    void handleWindow(msg.id, msg.t0, msg.t1);
  }
};
