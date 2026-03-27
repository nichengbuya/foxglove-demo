const MAGIC_BYTES = [0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a];

const OPCODES = {
  header: 0x01,
  footer: 0x02,
  schema: 0x03,
  channel: 0x04,
  message: 0x05,
  chunk: 0x06,
  statistics: 0x0b,
  dataEnd: 0x0f,
} as const;

type BrowserSchema = {
  id: number;
  name: string;
  encoding: string;
};

type BrowserChannel = {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding: string;
  metadata: Record<string, string>;
  messageCount: number;
};

export type McapViewerSummary = {
  profile: string;
  library: string;
  schemaCount: number;
  channelCount: number;
  messageCount: number;
  chunkCount: number;
  hasChunks: boolean;
  fileSize: number;
  topics: BrowserChannel[];
  schemas: BrowserSchema[];
  warnings: string[];
};

class BufferCursor {
  private offset = 0;

  constructor(
    private readonly dataView: DataView,
    private readonly bytes: Uint8Array,
  ) {}

  get position(): number {
    return this.offset;
  }

  set position(next: number) {
    this.offset = next;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  skip(length: number) {
    this.ensure(length);
    this.offset += length;
  }

  ensure(length: number) {
    if (this.offset + length > this.bytes.length) {
      throw new Error('Unexpected end of file while parsing MCAP.');
    }
  }

  readUint8(): number {
    this.ensure(1);
    const value = this.dataView.getUint8(this.offset);
    this.offset += 1;
    return value;
  }

  readUint16(): number {
    this.ensure(2);
    const value = this.dataView.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }

  readUint32(): number {
    this.ensure(4);
    const value = this.dataView.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  readUint64(): bigint {
    this.ensure(8);
    const value = this.dataView.getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readBytes(length: number): Uint8Array {
    this.ensure(length);
    const slice = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readString(): string {
    const length = this.readUint32();
    return new TextDecoder().decode(this.readBytes(length));
  }

  readStringMap(): Record<string, string> {
    const byteLength = this.readUint32();
    const end = this.offset + byteLength;
    const result: Record<string, string> = {};

    while (this.offset < end) {
      const key = this.readString();
      const value = this.readString();
      result[key] = value;
    }

    if (this.offset !== end) {
      throw new Error('Malformed MCAP map field.');
    }

    return result;
  }
}

function hasValidMagic(bytes: Uint8Array, start: number): boolean {
  if (start < 0 || start + MAGIC_BYTES.length > bytes.length) return false;
  return MAGIC_BYTES.every((byte, index) => bytes[start + index] === byte);
}

function toSafeNumber(value: bigint): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value > max) {
    throw new Error('MCAP record is too large for this browser demo.');
  }
  return Number(value);
}

export function parseMcapSummary(buffer: ArrayBuffer): McapViewerSummary {
  const bytes = new Uint8Array(buffer);
  const dataView = new DataView(buffer);
  const cursor = new BufferCursor(dataView, bytes);
  const channels = new Map<number, BrowserChannel>();
  const schemas = new Map<number, BrowserSchema>();
  const warnings: string[] = [];

  if (bytes.length < MAGIC_BYTES.length * 2) {
    throw new Error('File is too small to be a valid MCAP file.');
  }

  if (!hasValidMagic(bytes, 0) || !hasValidMagic(bytes, bytes.length - MAGIC_BYTES.length)) {
    throw new Error('Invalid MCAP magic bytes.');
  }

  cursor.skip(MAGIC_BYTES.length);

  let profile = '';
  let library = '';
  let messageCount = 0;
  let chunkCount = 0;

  while (cursor.position < bytes.length - MAGIC_BYTES.length) {
    const opcode = cursor.readUint8();
    const contentLength = toSafeNumber(cursor.readUint64());
    const recordStart = cursor.position;

    switch (opcode) {
      case OPCODES.header: {
        profile = cursor.readString();
        library = cursor.readString();
        break;
      }
      case OPCODES.schema: {
        const id = cursor.readUint16();
        const name = cursor.readString();
        const encoding = cursor.readString();
        const dataLength = cursor.readUint32();
        cursor.skip(dataLength);
        if (id !== 0 && !schemas.has(id)) {
          schemas.set(id, { id, name, encoding });
        }
        break;
      }
      case OPCODES.channel: {
        const id = cursor.readUint16();
        const schemaId = cursor.readUint16();
        const topic = cursor.readString();
        const messageEncoding = cursor.readString();
        const metadata = cursor.readStringMap();

        if (!channels.has(id)) {
          channels.set(id, {
            id,
            schemaId,
            topic,
            messageEncoding,
            metadata,
            messageCount: 0,
          });
        }
        break;
      }
      case OPCODES.message: {
        const channelId = cursor.readUint16();
        cursor.readUint32();
        cursor.readUint64();
        cursor.readUint64();

        const bytesRemainingInRecord = recordStart + contentLength - cursor.position;
        cursor.skip(bytesRemainingInRecord);

        messageCount += 1;
        const channel = channels.get(channelId);
        if (channel) {
          channel.messageCount += 1;
        }
        break;
      }
      case OPCODES.chunk: {
        chunkCount += 1;
        cursor.skip(contentLength);
        break;
      }
      case OPCODES.statistics:
      case OPCODES.dataEnd:
      case OPCODES.footer: {
        cursor.skip(contentLength);
        break;
      }
      default: {
        cursor.skip(contentLength);
      }
    }

    const consumed = cursor.position - recordStart;
    if (consumed !== contentLength) {
      cursor.position = recordStart + contentLength;
    }
  }

  if (chunkCount > 0) {
    warnings.push('当前第一版 viewer 只统计顶层 Message 记录，Chunk 内消息还没有展开解析。');
  }

  return {
    profile,
    library,
    schemaCount: schemas.size,
    channelCount: channels.size,
    messageCount,
    chunkCount,
    hasChunks: chunkCount > 0,
    fileSize: bytes.length,
    topics: Array.from(channels.values()).sort((a, b) => a.topic.localeCompare(b.topic)),
    schemas: Array.from(schemas.values()).sort((a, b) => a.id - b.id),
    warnings,
  };
}
