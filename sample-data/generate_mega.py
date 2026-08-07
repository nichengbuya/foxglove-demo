#!/usr/bin/env python3
"""Build a streaming-demo MCAP from a base recording.

It re-emits a base recording (real point clouds, cameras, boxes, ego pose) into
a fresh chunked+zstd MCAP that the viewer loads via the "大文件" button. By
default it emits the recording once (LOOPS=1); raise LOOPS to concatenate the
recording N times with a growing time offset for a larger stress-test file.

Usage:
    python3 sample-data/generate_mega.py [SOURCE.mcap] [OUTPUT.mcap] [LOOPS]

Defaults:
    SOURCE = public/samples/nuscenes-scene0-full.mcap
    OUTPUT = public/samples/nuscenes-mega.mcap
    LOOPS  = 1
"""

import os
import sys

from mcap.reader import make_reader
from mcap.writer import Writer, CompressionType

HERE = os.path.dirname(__file__)
DEFAULT_SRC = os.path.join(HERE, "..", "public", "samples", "nuscenes-scene0-full.mcap")
DEFAULT_OUT = os.path.join(HERE, "..", "public", "samples", "nuscenes-mega.mcap")

SRC = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC)
OUT = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else DEFAULT_OUT)
LOOPS = int(sys.argv[3]) if len(sys.argv) > 3 else 1  # repeat count (1 = single)
GAP_NS = 1_000_000  # 1 ms gap between loops so timestamps stay strictly increasing


def main():
    # First pass: discover the source time span.
    with open(SRC, "rb") as f:
        summary = make_reader(f).get_summary()
    start = summary.statistics.message_start_time
    end = summary.statistics.message_end_time
    span = end - start
    print(f"source span {span/1e9:.2f}s, {summary.statistics.message_count} msgs, looping ×{LOOPS}")

    with open(OUT, "wb") as out_fh:
        writer = Writer(out_fh, compression=CompressionType.ZSTD)
        writer.start(profile="", library="mega-loop")

        # Register every schema + channel once, keeping id maps.
        schema_ids = {}
        channel_ids = {}
        with open(SRC, "rb") as f:
            src_summary = make_reader(f).get_summary()
        for sid, s in src_summary.schemas.items():
            schema_ids[sid] = writer.register_schema(name=s.name, encoding=s.encoding, data=s.data)
        for cid, c in src_summary.channels.items():
            channel_ids[cid] = writer.register_channel(
                topic=c.topic,
                message_encoding=c.message_encoding,
                schema_id=schema_ids[c.schema_id],
                metadata=dict(c.metadata),
            )

        for loop in range(LOOPS):
            offset = loop * (span + GAP_NS)
            with open(SRC, "rb") as f:
                reader = make_reader(f)
                for schema, channel, message in reader.iter_messages():
                    writer.add_message(
                        channel_id=channel_ids[channel.id],
                        log_time=message.log_time - start + offset,
                        data=message.data,
                        publish_time=message.publish_time - start + offset,
                        sequence=message.sequence,
                    )
            mb = os.path.getsize(OUT) / 1e6
            print(f"  loop {loop + 1}/{LOOPS} done  ({mb:.1f} MB)")

        writer.finish()

    mb = os.path.getsize(OUT) / 1e6
    print(f"done: {mb:.1f} MB → {OUT}")


if __name__ == "__main__":
    main()
