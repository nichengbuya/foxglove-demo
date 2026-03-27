import { buildSampleMcap } from '@/lib/mcap';
import { NextRequest } from 'next/server';

export const runtime = 'nodejs';

function createMcapResponse(fileName: string): Response {
  const mcap = buildSampleMcap();
  const body = new Uint8Array(mcap);

  return new Response(body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Content-Length': String(mcap.byteLength),
    }
  });
}

export async function GET(): Promise<Response> {
  return createMcapResponse('demo-joint-states.mcap');
}

export async function POST(req: NextRequest): Promise<Response> {
  const formData = await req.formData();
  const fileName = (formData.get('fileName') || 'demo-sample.mcap').toString();
  return createMcapResponse(fileName);
}
