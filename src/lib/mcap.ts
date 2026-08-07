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

function jsonSchema(title: string, properties: Record<string, { type: string }>): Buffer {
  return Buffer.from(
    JSON.stringify({ title, type: 'object', properties }, null, 2),
    'utf8',
  );
}

/**
 * Build a small multi-topic demo MCAP describing a robot driving in a circle:
 *   /robot/pose           Pose2D    (x, y, theta)  – 10 Hz
 *   /robot/joint_states   JointState(name, position, velocity) – 10 Hz
 *   /sensors/temperature  Temperature(celsius)     – 2 Hz
 * All messages are JSON encoded so the browser viewer can decode them directly.
 */
export function buildSampleMcap(): Buffer {
  const header = buildHeader('demo.mcap.example', 'my-app/nextjs-demo');

  const schemas = [
    buildSchema(1, 'demo.Pose2D', 'jsonschema', jsonSchema('Pose2D', {
      x: { type: 'number' },
      y: { type: 'number' },
      theta: { type: 'number' },
    })),
    buildSchema(2, 'demo.JointState', 'jsonschema', jsonSchema('JointState', {
      name: { type: 'string' },
      position: { type: 'number' },
      velocity: { type: 'number' },
    })),
    buildSchema(3, 'demo.Temperature', 'jsonschema', jsonSchema('Temperature', {
      celsius: { type: 'number' },
    })),
  ];

  const channels = [
    buildChannel(1, 1, '/robot/pose', 'json', { frame: 'odom' }),
    buildChannel(2, 2, '/robot/joint_states', 'json', { frame: 'base_link', unit: 'radian' }),
    buildChannel(3, 3, '/sensors/temperature', 'json', { unit: 'celsius' }),
  ];

  const baseTime = 1742947200000000000n;
  const dtNs = 100_000_000n; // 100ms -> 10Hz
  const poseCount = 60;

  const messages: Buffer[] = [];
  const channelCounts = new Map<number, bigint>([
    [1, 0n],
    [2, 0n],
    [3, 0n],
  ]);
  const minTime = baseTime;
  let maxTime = baseTime;

  const pushMessage = (channelId: number, seq: number, time: bigint, payload: unknown) => {
    messages.push(
      buildMessage({
        channelId,
        sequence: seq,
        logTime: time,
        publishTime: time,
        data: Buffer.from(JSON.stringify(payload), 'utf8'),
      }),
    );
    channelCounts.set(channelId, (channelCounts.get(channelId) ?? 0n) + 1n);
    if (time > maxTime) maxTime = time;
  };

  for (let i = 0; i < poseCount; i += 1) {
    const time = baseTime + BigInt(i) * dtNs;
    const secs = i * 0.1;
    // Pose: robot driving a circle of radius 3.
    pushMessage(1, i + 1, time, {
      x: Number((3 * Math.cos(secs * 0.4)).toFixed(4)),
      y: Number((3 * Math.sin(secs * 0.4)).toFixed(4)),
      theta: Number((secs * 0.4).toFixed(4)),
    });
    // Joint state: sinusoidal position/velocity.
    pushMessage(2, i + 1, time, {
      name: 'joint_1',
      position: Number(Math.sin(secs).toFixed(4)),
      velocity: Number(Math.cos(secs).toFixed(4)),
    });
    // Temperature at 2Hz (every 5th pose tick).
    if (i % 5 === 0) {
      pushMessage(3, Math.floor(i / 5) + 1, time, {
        celsius: Number((25 + 2 * Math.sin(secs * 0.5)).toFixed(4)),
      });
    }
  }

  const dataEnd = buildDataEnd();
  const statistics = buildStatistics({
    messageCount: BigInt(messages.length),
    schemaCount: schemas.length,
    channelCount: channels.length,
    messageStartTime: minTime,
    messageEndTime: maxTime,
    channelMessageCounts: Array.from(channelCounts.entries()),
  });

  const leadingSections = [MAGIC_BYTES, header, ...schemas, ...channels, ...messages, dataEnd];
  const leadingSize = leadingSections.reduce((sum, section) => sum + section.length, 0);

  // Summary section: re-emit schemas + channels grouped, then statistics.
  const schemasLength = schemas.reduce((sum, s) => sum + s.length, 0);
  const channelsLength = channels.reduce((sum, c) => sum + c.length, 0);

  const summaryStart = BigInt(leadingSize);
  const summarySchemaStart = summaryStart;
  const summaryChannelStart = summarySchemaStart + BigInt(schemasLength);
  const summaryStatsStart = summaryChannelStart + BigInt(channelsLength);

  const summarySections = [...schemas, ...channels, statistics];
  const summaryOffsets = [
    buildSummaryOffset(OPCODES.schema, summarySchemaStart, BigInt(schemasLength)),
    buildSummaryOffset(OPCODES.channel, summaryChannelStart, BigInt(channelsLength)),
    buildSummaryOffset(OPCODES.statistics, summaryStatsStart, BigInt(statistics.length)),
  ];

  const summaryOffsetStart =
    summaryStart + BigInt(summarySections.reduce((sum, section) => sum + section.length, 0));
  const footer = buildFooter(summaryStart, summaryOffsetStart);

  return Buffer.concat([
    ...leadingSections,
    ...summarySections,
    ...summaryOffsets,
    footer,
    MAGIC_BYTES,
  ]);
}
