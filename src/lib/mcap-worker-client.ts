// Main-thread client for the MCAP window worker. Wraps postMessage/onmessage
// in a promise-based API and rebuilds the render-ready messages into the
// McapMessagePoint shape the panels already understand.

import type { McapMessagePoint } from './mcap-browser';
import type { IndexTopic } from './mcap-index';
import type {
  WorkerResponse,
  WorkerSource,
  WireMessage,
} from './mcap-worker-types';

export type WindowOpenResult = {
  topics: IndexTopic[];
  timeRange: { min: number; max: number } | null;
  schemaCount: number;
  chunkCount: number;
  fileSize: number;
};

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/** Rehydrate a wire message into the McapMessagePoint the panels expect. */
function toMessagePoint(wire: WireMessage): McapMessagePoint {
  return {
    channelId: wire.channelId,
    sequence: 0,
    logTimeNs: '0',
    publishTimeNs: '0',
    logTimeMs: wire.logTimeMs,
    publishTimeMs: wire.logTimeMs,
    data: undefined,
    rawText: wire.rawText,
    render: wire.render,
  };
}

export class McapWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL('./mcap.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (!msg.ok) {
        p.reject(new Error(msg.error));
        return;
      }
      p.resolve(msg);
    };
    this.worker.onerror = (event) => {
      for (const [, p] of this.pending) p.reject(new Error(event.message || 'worker error'));
      this.pending.clear();
    };
  }

  private request<T>(payload: object, id: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Watchdog: never let a request hang forever (e.g. a wedged worker),
      // which would freeze the viewer's busy guard. Reject after a timeout so
      // the caller can surface an error / retry instead of silently stalling.
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('worker request timed out'));
      }, 30_000);
      this.pending.set(id, {
        resolve: ((v: unknown) => {
          clearTimeout(timer);
          (resolve as (x: unknown) => void)(v);
        }) as (v: unknown) => void,
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.worker.postMessage(payload);
    });
  }

  async open(source: WorkerSource): Promise<WindowOpenResult> {
    // Resolve relative/root-relative URLs against the page origin here — inside
    // the worker, `fetch` would resolve them against the worker script URL and
    // fail to parse a path like "/samples/foo.mcap".
    const resolved: WorkerSource =
      source.kind === 'http'
        ? { kind: 'http', url: new URL(source.url, window.location.href).href }
        : source;
    const id = this.nextId++;
    const msg = await this.request<Extract<WorkerResponse, { type: 'open'; ok: true }>>(
      { type: 'open', id, source: resolved },
      id,
    );
    return {
      topics: msg.topics,
      timeRange: msg.timeRange,
      schemaCount: msg.schemaCount,
      chunkCount: msg.chunkCount,
      fileSize: msg.fileSize,
    };
  }

  async loadWindow(t0: number, t1: number): Promise<Map<number, McapMessagePoint[]>> {
    const id = this.nextId++;
    const msg = await this.request<Extract<WorkerResponse, { type: 'window'; ok: true }>>(
      { type: 'window', id, t0, t1 },
      id,
    );
    const byTopic = new Map<number, McapMessagePoint[]>();
    for (const [channelId, wires] of msg.byTopic) {
      byTopic.set(channelId, wires.map(toMessagePoint));
    }
    return byTopic;
  }

  terminate() {
    // Reject any in-flight requests so their awaiters (and the busy guard's
    // finally block) run — otherwise a load pending at terminate time would
    // leave the caller's `windowBusy` flag stuck true forever.
    for (const [, p] of this.pending) p.reject(new Error('worker terminated'));
    this.pending.clear();
    this.worker.terminate();
  }
}
