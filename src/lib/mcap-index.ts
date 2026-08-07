// Index-only MCAP reader: parses the file's footer + summary section (schemas,
// channels, chunk index) WITHOUT reading any message data. This lets the viewer
// show the topic list + global time range for huge files by reading only a few
// KB from the end, and later fetch just the chunk byte-ranges it needs.

export interface ByteReader {
  size(): number;
  /** Read `length` bytes starting at `offset`. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

const MAGIC_LEN = 8;
const OP = {
  schema: 0x03,
  channel: 0x04,
  chunkIndex: 0x08,
  statistics: 0x0b,
  footer: 0x02,
} as const;

class Cursor {
  offset = 0;
  private view: DataView;
  constructor(private bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get remaining() {
    return this.bytes.length - this.offset;
  }
  u8() {
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }
  u16() {
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }
  u32() {
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }
  u64(): bigint {
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return v;
  }
  bytes_(len: number) {
    const s = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
  string() {
    return new TextDecoder().decode(this.bytes_(this.u32()));
  }
  skip(len: number) {
    this.offset += len;
  }
}

export type IndexTopic = {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding: string;
  schemaName?: string;
  schemaEncoding?: string;
};

export type ChunkSlot = {
  startTimeMs: number;
  endTimeMs: number;
  chunkOffset: number; // byte offset of the Chunk record in the file
  chunkLength: number; // byte length of the Chunk record
  compression: string;
  uncompressedSize: number;
};

export type IndexSchema = { id: number; name: string; encoding: string; data: Uint8Array };

export type McapIndex = {
  topics: IndexTopic[];
  chunks: ChunkSlot[];
  schemasById: Map<number, IndexSchema>;
  timeRange: { min: number; max: number } | null;
  bytesRead: number;
};

function toMs(ns: bigint): number {
  return Number(ns / 1_000_000n);
}

export async function parseMcapIndex(reader: ByteReader): Promise<McapIndex> {
  const fileSize = reader.size();
  let bytesRead = 0;

  // Footer record layout at end: [ ...records..., Footer(1+8+20), MAGIC(8) ].
  // Footer content = summaryStart(u64) + summaryOffsetStart(u64) + summaryCrc(u32).
  const footerTotal = 1 + 8 + 20 + MAGIC_LEN; // 37
  const tail = await reader.read(fileSize - footerTotal, footerTotal);
  bytesRead += tail.length;
  const fc = new Cursor(tail);
  const op = fc.u8();
  const len = Number(fc.u64());
  if (op !== OP.footer || len !== 20) {
    throw new Error('Not a valid indexed MCAP (footer missing).');
  }
  const summaryStart = Number(fc.u64());
  if (summaryStart === 0) {
    throw new Error('MCAP has no summary section (unindexed file).');
  }

  // Summary section spans [summaryStart, footerStart).
  const footerStart = fileSize - footerTotal;
  const summary = await reader.read(summaryStart, footerStart - summaryStart);
  bytesRead += summary.length;

  const schemas = new Map<number, IndexSchema>();
  const channels = new Map<number, IndexTopic>();
  const chunks: ChunkSlot[] = [];
  let minTime = Infinity;
  let maxTime = -Infinity;

  const cur = new Cursor(summary);
  while (cur.remaining >= 9) {
    const opcode = cur.u8();
    const recordLen = Number(cur.u64());
    const end = cur.offset + recordLen;

    if (opcode === OP.schema) {
      const id = cur.u16();
      const name = cur.string();
      const encoding = cur.string();
      const dataLen = cur.u32();
      const data = cur.bytes_(dataLen).slice();
      if (!schemas.has(id)) schemas.set(id, { id, name, encoding, data });
    } else if (opcode === OP.channel) {
      const id = cur.u16();
      const schemaId = cur.u16();
      const topic = cur.string();
      const messageEncoding = cur.string();
      // metadata map
      const mapLen = cur.u32();
      cur.skip(mapLen);
      if (!channels.has(id)) {
        channels.set(id, { id, schemaId, topic, messageEncoding });
      }
    } else if (opcode === OP.chunkIndex) {
      const startTime = cur.u64();
      const endTime = cur.u64();
      const chunkOffset = Number(cur.u64());
      const chunkLength = Number(cur.u64());
      const miLen = cur.u32(); // message_index_offsets map
      cur.skip(miLen);
      cur.u64(); // message_index_length
      const compression = cur.string();
      cur.u64(); // compressed_size
      const uncompressedSize = Number(cur.u64());
      const s = toMs(startTime);
      const e = toMs(endTime);
      if (s < minTime) minTime = s;
      if (e > maxTime) maxTime = e;
      chunks.push({
        startTimeMs: s,
        endTimeMs: e,
        chunkOffset,
        chunkLength,
        compression,
        uncompressedSize,
      });
    }
    cur.offset = end;
  }

  const topics = Array.from(channels.values())
    .map((c) => {
      const schema = schemas.get(c.schemaId);
      return { ...c, schemaName: schema?.name, schemaEncoding: schema?.encoding };
    })
    .sort((a, b) => a.topic.localeCompare(b.topic));

  chunks.sort((a, b) => a.startTimeMs - b.startTimeMs);

  return {
    topics,
    chunks,
    schemasById: schemas,
    timeRange: Number.isFinite(minTime) ? { min: minTime, max: maxTime } : null,
    bytesRead,
  };
}
