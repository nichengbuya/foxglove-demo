const MAGIC_BYTES = Buffer.from([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);

const OPCODES = {
  header: 0x01,
  footer: 0x02,
  schema: 0x03,
  channel: 0x04,
  message: 0x05,
  statistics: 0x0b,
  dataEnd: 0x0f,
  summaryOffset: 0x0e,
} as const;

type MessageInput = {
  channelId: number;
  sequence: number;
  logTime: bigint;
  publishTime: bigint;
  data: Buffer;
};

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);
  return buffer;
}

function u64(value: bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value, 0);
  return buffer;
}

function stringField(value: string): Buffer {
  const data = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(data.length), data]);
}

function bytes32Field(value: Buffer): Buffer {
  return Buffer.concat([u32(value.length), value]);
}

function mapStringStringField(value: Record<string, string>): Buffer {
  const entries = Object.entries(value).map(([key, entryValue]) =>
    Buffer.concat([stringField(key), stringField(entryValue)])
  );
  const payload = Buffer.concat(entries);
  return Buffer.concat([u32(payload.length), payload]);
}

function mapU16U64Field(value: Array<[number, bigint]>): Buffer {
  const entries = value.map(([key, entryValue]) => Buffer.concat([u16(key), u64(entryValue)]));
  const payload = Buffer.concat(entries);
  return Buffer.concat([u32(payload.length), payload]);
}

function record(opcode: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([opcode]), u64(BigInt(content.length)), content]);
}

function buildHeader(profile: string, library: string): Buffer {
  return record(OPCODES.header, Buffer.concat([stringField(profile), stringField(library)]));
}

function buildSchema(
  id: number,
  name: string,
  encoding: string,
  data: Buffer,
): Buffer {
  return record(
    OPCODES.schema,
    Buffer.concat([u16(id), stringField(name), stringField(encoding), bytes32Field(data)]),
  );
}

function buildChannel(
  id: number,
  schemaId: number,
  topic: string,
  messageEncoding: string,
  metadata: Record<string, string>,
): Buffer {
  return record(
    OPCODES.channel,
    Buffer.concat([
      u16(id),
      u16(schemaId),
      stringField(topic),
      stringField(messageEncoding),
      mapStringStringField(metadata),
    ]),
  );
}

function buildMessage(message: MessageInput): Buffer {
  return record(
    OPCODES.message,
    Buffer.concat([
      u16(message.channelId),
      u32(message.sequence),
      u64(message.logTime),
      u64(message.publishTime),
      message.data,
    ]),
  );
}

function buildStatistics(args: {
  messageCount: bigint;
  schemaCount: number;
  channelCount: number;
  messageStartTime: bigint;
  messageEndTime: bigint;
  channelMessageCounts: Array<[number, bigint]>;
}): Buffer {
  return record(
    OPCODES.statistics,
    Buffer.concat([
      u64(args.messageCount),
      u16(args.schemaCount),
      u32(args.channelCount),
      u32(0),
      u32(0),
      u32(0),
      u64(args.messageStartTime),
      u64(args.messageEndTime),
      mapU16U64Field(args.channelMessageCounts),
    ]),
  );
}

function buildDataEnd(): Buffer {
  return record(OPCODES.dataEnd, u32(0));
}

function buildSummaryOffset(groupOpcode: number, groupStart: bigint, groupLength: bigint): Buffer {
  return record(
    OPCODES.summaryOffset,
    Buffer.concat([Buffer.from([groupOpcode]), u64(groupStart), u64(groupLength)]),
  );
}

function buildFooter(summaryStart: bigint, summaryOffsetStart: bigint): Buffer {
  return record(
    OPCODES.footer,
    Buffer.concat([u64(summaryStart), u64(summaryOffsetStart), u32(0)]),
  );
}

export function buildSampleMcap(): Buffer {
  const schemaContent = Buffer.from(
    JSON.stringify(
      {
        title: 'JointState',
        type: 'object',
        properties: {
          name: { type: 'string' },
          position: { type: 'number' },
          velocity: { type: 'number' },
        },
        required: ['name', 'position', 'velocity'],
      },
      null,
      2,
    ),
    'utf8',
  );

  const header = buildHeader('demo.mcap.example', 'my-app/nextjs-demo');
  const schema = buildSchema(1, 'demo.JointState', 'jsonschema', schemaContent);
  const channel = buildChannel(1, 1, '/demo/joint_states', 'json', {
    frame: 'base_link',
    unit: 'radian',
  });

  const baseTime = 1742947200000000000n;
  const samples = [
    { name: 'joint_1', position: 0.12, velocity: 0.4 },
    { name: 'joint_2', position: 0.48, velocity: 0.32 },
    { name: 'joint_3', position: 0.91, velocity: 0.18 },
  ];

  const messages = samples.map((sample, index) =>
    buildMessage({
      channelId: 1,
      sequence: index + 1,
      logTime: baseTime + BigInt(index) * 1_000_000_000n,
      publishTime: baseTime + BigInt(index) * 1_000_000_000n,
      data: Buffer.from(JSON.stringify(sample), 'utf8'),
    }),
  );

  const dataEnd = buildDataEnd();
  const statistics = buildStatistics({
    messageCount: BigInt(messages.length),
    schemaCount: 1,
    channelCount: 1,
    messageStartTime: baseTime,
    messageEndTime: baseTime + BigInt(messages.length - 1) * 1_000_000_000n,
    channelMessageCounts: [[1, BigInt(messages.length)]],
  });

  const leadingSections = [MAGIC_BYTES, header, schema, channel, ...messages, dataEnd];
  const leadingSize = leadingSections.reduce((sum, section) => sum + section.length, 0);

  const summaryStart = BigInt(leadingSize);
  const summarySchemaStart = summaryStart;
  const summaryChannelStart = summarySchemaStart + BigInt(schema.length);
  const summaryStatsStart = summaryChannelStart + BigInt(channel.length);

  const summarySections = [schema, channel, statistics];
  const summaryOffsets = [
    buildSummaryOffset(OPCODES.schema, summarySchemaStart, BigInt(schema.length)),
    buildSummaryOffset(OPCODES.channel, summaryChannelStart, BigInt(channel.length)),
    buildSummaryOffset(OPCODES.statistics, summaryStatsStart, BigInt(statistics.length)),
  ];

  const summaryOffsetStart =
    summaryStart +
    BigInt(summarySections.reduce((sum, section) => sum + section.length, 0));
  const footer = buildFooter(summaryStart, summaryOffsetStart);

  return Buffer.concat([
    ...leadingSections,
    ...summarySections,
    ...summaryOffsets,
    footer,
    MAGIC_BYTES,
  ]);
}
