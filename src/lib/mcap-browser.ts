import { decompress as zstdDecompress } from 'fzstd';
import lz4 from 'lz4js';
import protobuf from 'protobufjs';
import descriptor from 'protobufjs/ext/descriptor';
import { parse as parseRosMsg } from '@foxglove/rosmsg';
import { MessageReader as Ros2MessageReader } from '@foxglove/rosmsg2-serialization';
import type { RenderPayload } from './foxglove';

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

export type BrowserSchema = {
  id: number;
  name: string;
  encoding: string;
  data?: Uint8Array;
};

type BrowserChannel = {
  id: number;
  schemaId: number;
  topic: string;
  messageEncoding: string;
  metadata: Record<string, string>;
  messageCount: number;
};

export type McapMessagePoint = {
  channelId: number;
  sequence: number;
  logTimeNs: string;
  publishTimeNs: string;
  logTimeMs: number;
  publishTimeMs: number;
  data: unknown;
  rawText: string;
  // Pre-extracted, render-ready payload (produced off the main thread by the
  // window worker). When present, panels use this directly instead of decoding
  // `data` on the main thread.
  render?: RenderPayload;
};

type McapViewerBase = {
  profile: string;
  library: string;
  schemaCount: number;
  channelCount: number;
  messageCount: number;
  chunkCount: number;
  hasChunks: boolean;
  fileSize: number;
  schemas: BrowserSchema[];
  warnings: string[];
};

export type McapViewerSummary = McapViewerBase & {
  topics: BrowserChannel[];
};

export type McapViewerTopic = BrowserChannel & {
  schemaName?: string;
  schemaEncoding?: string;
  messages: McapMessagePoint[];
};

export type McapViewerData = McapViewerBase & {
  topics: McapViewerTopic[];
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

function jsonPreview(value: unknown): string {
  try {
    return JSON.stringify(
      value,
      (_key, entry) => {
        // Keep the preview small: don't dump raw binary blobs (images, packed
        // point clouds) or very long numeric arrays into the JSON view.
        if (entry instanceof Uint8Array) return `<bytes: ${entry.length}>`;
        if (Array.isArray(entry) && entry.length > 64) return `<array: ${entry.length}>`;
        if (typeof entry === 'bigint') return entry.toString();
        return entry;
      },
      2,
    );
  } catch {
    return String(value);
  }
}

/** Build a protobuf message type from a schema's embedded FileDescriptorSet. */
function buildProtoType(schema: BrowserSchema): protobuf.Type | null {
  if (!schema.data) return null;
  try {
    const set = descriptor.FileDescriptorSet.decode(schema.data);
    // `fromDescriptor` is added at runtime by the protobufjs descriptor
    // extension (imported above) but isn't on the static type definition.
    const RootWithDescriptor = protobuf.Root as unknown as {
      fromDescriptor(descriptorSet: unknown): protobuf.Root;
    };
    const root = RootWithDescriptor.fromDescriptor(set);
    root.resolveAll();
    return root.lookupType(schema.name);
  } catch {
    return null;
  }
}

/** Build a ROS 2 CDR message reader from a schema's ros2msg definition text. */
function buildCdrReader(schema: BrowserSchema): Ros2MessageReader | null {
  if (!schema.data) return null;
  try {
    const text = new TextDecoder().decode(schema.data);
    const definitions = parseRosMsg(text, { ros2: true });
    return new Ros2MessageReader(definitions);
  } catch {
    return null;
  }
}

export function decodeMessage(
  rawBytes: Uint8Array,
  channel: { messageEncoding: string },
  schema: BrowserSchema | undefined,
  protoTypes: Map<number, protobuf.Type | null>,
  cdrReaders: Map<number, Ros2MessageReader | null>,
): { data: unknown; rawText: string } {
  const encoding = channel.messageEncoding;

  if (encoding === 'json') {
    const rawText = new TextDecoder().decode(rawBytes);
    try {
      return { data: JSON.parse(rawText), rawText };
    } catch {
      return { data: rawText, rawText };
    }
  }

  if (encoding === 'protobuf' && schema?.encoding === 'protobuf') {
    let type = protoTypes.get(schema.id);
    if (type === undefined) {
      type = buildProtoType(schema);
      protoTypes.set(schema.id, type);
    }
    if (type) {
      try {
        const message = type.decode(rawBytes);
        const data = type.toObject(message, {
          longs: Number,
          enums: Number,
          defaults: false,
        });
        return { data, rawText: jsonPreview(data) };
      } catch {
        // fall through to raw preview below
      }
    }
  }

  if (
    (encoding === 'cdr' || encoding === 'ros2') &&
    (schema?.encoding === 'ros2msg' || schema?.encoding === 'ros2idl')
  ) {
    let reader = cdrReaders.get(schema.id);
    if (reader === undefined) {
      reader = buildCdrReader(schema);
      cdrReaders.set(schema.id, reader);
    }
    if (reader) {
      try {
        const data = reader.readMessage(rawBytes);
        return { data, rawText: jsonPreview(data) };
      } catch {
        // fall through to raw preview below
      }
    }
  }

  return { data: `<${encoding} ${rawBytes.length} bytes>`, rawText: `<${encoding}, ${rawBytes.length} bytes, 未解码>` };
}

type ParseState = {
  channels: Map<number, McapViewerTopic>;
  schemas: Map<number, BrowserSchema>;
  protoTypes: Map<number, protobuf.Type | null>;
  cdrReaders: Map<number, Ros2MessageReader | null>;
  warnings: string[];
  profile: string;
  library: string;
  messageCount: number;
  chunkCount: number;
};

export function decompressChunk(compression: string, compressed: Uint8Array): Uint8Array {
  if (compression === '') {
    return compressed;
  }
  if (compression === 'zstd') {
    return zstdDecompress(compressed);
  }
  if (compression === 'lz4') {
    return lz4.decompress(compressed);
  }
  throw new Error(`Unsupported chunk compression: "${compression}".`);
}

/**
 * Iterate MCAP records from the cursor until `endExclusive`, updating `state`.
 * Called for both the top-level record stream and the decompressed records
 * inside each Chunk record.
 */
function iterateRecords(cursor: BufferCursor, endExclusive: number, state: ParseState) {
  while (cursor.position < endExclusive) {
    const opcode = cursor.readUint8();
    const contentLength = toSafeNumber(cursor.readUint64());
    const recordStart = cursor.position;

    switch (opcode) {
      case OPCODES.header: {
        state.profile = cursor.readString();
        state.library = cursor.readString();
        break;
      }
      case OPCODES.schema: {
        const id = cursor.readUint16();
        const name = cursor.readString();
        const encoding = cursor.readString();
        const dataLength = cursor.readUint32();
        const data = cursor.readBytes(dataLength);
        if (id !== 0 && !state.schemas.has(id)) {
          state.schemas.set(id, { id, name, encoding, data });
        }
        break;
      }
      case OPCODES.channel: {
        const id = cursor.readUint16();
        const schemaId = cursor.readUint16();
        const topic = cursor.readString();
        const messageEncoding = cursor.readString();
        const metadata = cursor.readStringMap();

        if (!state.channels.has(id)) {
          state.channels.set(id, {
            id,
            schemaId,
            topic,
            messageEncoding,
            metadata,
            messageCount: 0,
            messages: [],
          });
        }
        break;
      }
      case OPCODES.message: {
        const channelId = cursor.readUint16();
        const sequence = cursor.readUint32();
        const logTime = cursor.readUint64();
        const publishTime = cursor.readUint64();
        const bytesRemainingInRecord = recordStart + contentLength - cursor.position;
        const messageBytes = cursor.readBytes(bytesRemainingInRecord);

        state.messageCount += 1;
        const channel = state.channels.get(channelId);
        if (channel) {
          channel.messageCount += 1;
          const schema = state.schemas.get(channel.schemaId);
          const decoded = decodeMessage(messageBytes, channel, schema, state.protoTypes, state.cdrReaders);
          channel.messages.push({
            channelId,
            sequence,
            logTimeNs: logTime.toString(),
            publishTimeNs: publishTime.toString(),
            logTimeMs: toSafeNumber(logTime / 1_000_000n),
            publishTimeMs: toSafeNumber(publishTime / 1_000_000n),
            data: decoded.data,
            rawText: decoded.rawText,
          });
        }
        break;
      }
      case OPCODES.chunk: {
        state.chunkCount += 1;
        cursor.readUint64(); // messageStartTime
        cursor.readUint64(); // messageEndTime
        cursor.readUint64(); // uncompressedSize
        cursor.readUint32(); // uncompressedCrc
        const compression = cursor.readString();
        const recordsByteLength = toSafeNumber(cursor.readUint64());
        const compressed = cursor.readBytes(recordsByteLength);

        try {
          const records = decompressChunk(compression, compressed);
          const innerView = new DataView(records.buffer, records.byteOffset, records.byteLength);
          const innerCursor = new BufferCursor(innerView, records);
          iterateRecords(innerCursor, records.length, state);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          state.warnings.push(`跳过了一个无法解压的 Chunk（${reason}）。`);
        }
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
}

export function parseMcapSummary(buffer: ArrayBuffer): McapViewerData {
  const bytes = new Uint8Array(buffer);
  const dataView = new DataView(buffer);
  const cursor = new BufferCursor(dataView, bytes);

  if (bytes.length < MAGIC_BYTES.length * 2) {
    throw new Error('File is too small to be a valid MCAP file.');
  }

  if (!hasValidMagic(bytes, 0) || !hasValidMagic(bytes, bytes.length - MAGIC_BYTES.length)) {
    throw new Error('Invalid MCAP magic bytes.');
  }

  cursor.skip(MAGIC_BYTES.length);

  const state: ParseState = {
    channels: new Map<number, McapViewerTopic>(),
    schemas: new Map<number, BrowserSchema>(),
    protoTypes: new Map<number, protobuf.Type | null>(),
    cdrReaders: new Map<number, Ros2MessageReader | null>(),
    warnings: [],
    profile: '',
    library: '',
    messageCount: 0,
    chunkCount: 0,
  };

  iterateRecords(cursor, bytes.length - MAGIC_BYTES.length, state);

  const { channels, schemas, warnings, profile, library, messageCount, chunkCount } = state;

  const topics = Array.from(channels.values())
    .map((topic) => {
      const schema = schemas.get(topic.schemaId);
      return {
        ...topic,
        schemaName: schema?.name,
        schemaEncoding: schema?.encoding,
      };
    })
    .sort((a, b) => a.topic.localeCompare(b.topic));

  return {
    profile,
    library,
    schemaCount: schemas.size,
    channelCount: channels.size,
    messageCount,
    chunkCount,
    hasChunks: chunkCount > 0,
    fileSize: bytes.length,
    topics,
    schemas: Array.from(schemas.values()).sort((a, b) => a.id - b.id),
    warnings,
  };
}
