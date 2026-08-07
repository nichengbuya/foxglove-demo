// Windowed MCAP reader: given the parsed index + a ByteReader, it fetches and
// decodes only the chunk(s) covering a requested time window, caching recently
// used chunks (LRU). Memory stays proportional to the window, not the file.

import { decodeMessage, decompressChunk, type McapMessagePoint } from './mcap-browser';
import type { ByteReader, ChunkSlot, McapIndex, IndexSchema } from './mcap-index';
import type protobuf from 'protobufjs';
import type { MessageReader as Ros2MessageReader } from '@foxglove/rosmsg2-serialization';

type ChannelInfo = { id: number; topic: string; messageEncoding: string; schemaId: number };

function readVarChunkMessages(
  chunkRecord: Uint8Array,
  channels: Map<number, ChannelInfo>,
  schemas: Map<number, IndexSchema>,
  protoTypes: Map<number, protobuf.Type | null>,
  cdrReaders: Map<number, Ros2MessageReader | null>,
): McapMessagePoint[] {
  const view = new DataView(chunkRecord.buffer, chunkRecord.byteOffset, chunkRecord.byteLength);
  let o = 0;
  const op = view.getUint8(o);
  o += 1;
  o += 8; // record length
  if (op !== 0x06) return []; // not a Chunk record

  o += 8; // message_start_time
  o += 8; // message_end_time
  o += 8; // uncompressed_size
  o += 4; // uncompressed_crc
  const compLen = view.getUint32(o, true);
  o += 4;
  const compression = new TextDecoder().decode(chunkRecord.subarray(o, o + compLen));
  o += compLen;
  const recordsLen = Number(view.getBigUint64(o, true));
  o += 8;
  const compressed = chunkRecord.subarray(o, o + recordsLen);

  const records = decompressChunk(compression, compressed);
  const rv = new DataView(records.buffer, records.byteOffset, records.byteLength);
  const messages: McapMessagePoint[] = [];
  let p = 0;
  while (p + 9 <= records.length) {
    const rop = rv.getUint8(p);
    const rlen = Number(rv.getBigUint64(p + 1, true));
    const start = p + 9;
    if (rop === 0x05) {
      // Message record
      const channelId = rv.getUint16(start, true);
      const sequence = rv.getUint32(start + 2, true);
      const logTime = rv.getBigUint64(start + 6, true);
      const publishTime = rv.getBigUint64(start + 14, true);
      const dataStart = start + 22;
      const data = records.subarray(dataStart, start + rlen);
      const channel = channels.get(channelId);
      if (channel) {
        const schema = schemas.get(channel.schemaId);
        // Lazy decode: a replay tool only ever displays ONE frame per topic at
        // a time, so decoding every message in a multi-second window up-front
        // (protobuf parse + point clouds) stalls the main thread. Instead we
        // keep the raw bytes and decode on first access to `.data`/`.rawText`,
        // caching the result. Only frames actually shown get decoded.
        const point = {
          channelId,
          sequence,
          logTimeNs: logTime.toString(),
          publishTimeNs: publishTime.toString(),
          logTimeMs: Number(logTime / 1_000_000n),
          publishTimeMs: Number(publishTime / 1_000_000n),
        } as McapMessagePoint;

        let decoded: { data: unknown; rawText: string } | null = null;
        const ensure = () => {
          if (!decoded) decoded = decodeMessage(data, channel, schema, protoTypes, cdrReaders);
          return decoded;
        };
        Object.defineProperty(point, 'data', {
          enumerable: true,
          configurable: true,
          get: () => ensure().data,
        });
        Object.defineProperty(point, 'rawText', {
          enumerable: true,
          configurable: true,
          get: () => ensure().rawText,
        });
        messages.push(point);
      }
    }
    p = start + rlen;
  }
  return messages;
}

export class McapWindowReader {
  private channels = new Map<number, ChannelInfo>();
  private protoTypes = new Map<number, protobuf.Type | null>();
  private cdrReaders = new Map<number, Ros2MessageReader | null>();
  private cache = new Map<number, McapMessagePoint[]>(); // key: chunkOffset
  private cacheOrder: number[] = [];
  bytesFetched = 0;

  constructor(
    private reader: ByteReader,
    private index: McapIndex,
    private maxCachedChunks = 8,
  ) {
    for (const t of index.topics) {
      this.channels.set(t.id, {
        id: t.id,
        topic: t.topic,
        messageEncoding: t.messageEncoding,
        schemaId: t.schemaId,
      });
    }
  }

  private async decodeChunk(slot: ChunkSlot): Promise<McapMessagePoint[]> {
    const cached = this.cache.get(slot.chunkOffset);
    if (cached) return cached;

    const bytes = await this.reader.read(slot.chunkOffset, slot.chunkLength);
    this.bytesFetched += bytes.length;
    const messages = readVarChunkMessages(
      bytes,
      this.channels,
      this.index.schemasById,
      this.protoTypes,
      this.cdrReaders,
    );

    this.cache.set(slot.chunkOffset, messages);
    this.cacheOrder.push(slot.chunkOffset);
    while (this.cacheOrder.length > this.maxCachedChunks) {
      const evicted = this.cacheOrder.shift()!;
      this.cache.delete(evicted);
    }
    return messages;
  }

  /** Chunks whose time span overlaps [t0, t1]. */
  chunksForWindow(t0: number, t1: number): ChunkSlot[] {
    return this.index.chunks.filter((c) => c.endTimeMs >= t0 && c.startTimeMs <= t1);
  }

  /** Decode all messages in [t0, t1], grouped by topic id. */
  async loadWindow(t0: number, t1: number): Promise<Map<number, McapMessagePoint[]>> {
    const slots = this.chunksForWindow(t0, t1);
    const byTopic = new Map<number, McapMessagePoint[]>();
    for (const slot of slots) {
      const messages = await this.decodeChunk(slot);
      for (const m of messages) {
        if (m.logTimeMs < t0 || m.logTimeMs > t1) continue;
        const list = byTopic.get(m.channelId) ?? [];
        list.push(m);
        byTopic.set(m.channelId, list);
      }
    }
    return byTopic;
  }
}
