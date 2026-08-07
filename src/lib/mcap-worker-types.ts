// Shared message protocol between the main thread and the MCAP window worker.
// Kept dependency-free so both sides can `import type` it without pulling in
// heavy decode libraries.

import type { RenderPayload } from './foxglove';
import type { IndexTopic } from './mcap-index';

export type WorkerSource =
  | { kind: 'blob'; file: Blob }
  | { kind: 'http'; url: string };

/** A single message reduced to what the panels/timeline actually need. */
export type WireMessage = {
  channelId: number;
  logTimeMs: number;
  rawText: string;
  render?: RenderPayload;
};

export type OpenRequest = { type: 'open'; id: number; source: WorkerSource };
export type WindowRequest = { type: 'window'; id: number; t0: number; t1: number };
export type WorkerRequest = OpenRequest | WindowRequest;

export type OpenResponse =
  | {
      type: 'open';
      id: number;
      ok: true;
      topics: IndexTopic[];
      timeRange: { min: number; max: number } | null;
      schemaCount: number;
      chunkCount: number;
      fileSize: number;
    }
  | { type: 'open'; id: number; ok: false; error: string };

export type WindowResponse =
  | {
      type: 'window';
      id: number;
      ok: true;
      t0: number;
      t1: number;
      byTopic: Array<[number, WireMessage[]]>;
    }
  | { type: 'window'; id: number; ok: false; error: string };

export type WorkerResponse = OpenResponse | WindowResponse;
