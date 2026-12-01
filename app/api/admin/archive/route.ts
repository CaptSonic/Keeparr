import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { archiveDashboard, executeArchive, inspectArchiveRun, previewArchive } from '@/lib/archive';
import { repairArchivePlaceholder, requestArchiveRestore } from '@/lib/archive-restore';
import { errorResponse } from '@/lib/route-helpers';
import { archiveRunLocks } from '@/lib/queries';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    await requireAdmin();
    const params = new URL(request.url).searchParams;
    const inspect = params.get('inspect');
    if (inspect !== null) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(inspect)) {
        return NextResponse.json({ error: 'bad_request' }, { status: 400 });
      }
      const result = await inspectArchiveRun(inspect);
      return NextResponse.json(result, {
        status: result.ok ? 200 : result.reason === 'not_found' ? 404 : 409,
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (params.get('locks') === '1') {
      return NextResponse.json({ locks: archiveRunLocks() }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const response = NextResponse.json(await archiveDashboard());
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    return errorResponse(error, 'api/admin/archive');
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireAdmin();
    const { ratingKey } = (await request.json()) as { ratingKey?: string };
    if (!ratingKey) {
      return NextResponse.json({ error: 'bad_request' }, { status: 400 });
    }
    const preview = await previewArchive(ratingKey, user.plexUserId);
    return NextResponse.json(preview, { status: preview.ready ? 200 : 409 });
  } catch (error) {
    return errorResponse(error, 'api/admin/archive');
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireAdmin();
    const { runId } = (await request.json()) as { runId?: string };
    if (!runId) {
      return NextResponse.json({ error: 'bad_request' }, { status: 400 });
    }
    const result = await executeArchive(runId, user.plexUserId);
    return NextResponse.json(result, { status: result.ok ? 200 : 409 });
  } catch (error) {
    return errorResponse(error, 'api/admin/archive');
  }
}

export async function PATCH(request: Request) {
  try {
    await requireAdmin();
    const body = (await request.json()) as {
      action?: 'restore' | 'repair-placeholder';
      instanceId?: string;
      episodeId?: number;
      episodeIds?: number[];
    };
    if (body.action === 'repair-placeholder') {
      if (!body.instanceId || !Number.isSafeInteger(body.episodeId) || body.episodeId! <= 0) {
        return NextResponse.json({ error: 'bad_request' }, { status: 400 });
      }
      const result = await repairArchivePlaceholder({
        instanceId: body.instanceId,
        episodeId: body.episodeId!,
      });
      return NextResponse.json(result, { status: result.ok ? 200 : 409 });
    }
    if (!body.instanceId || !Array.isArray(body.episodeIds) || body.episodeIds.length === 0 ||
        !body.episodeIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
      return NextResponse.json({ error: 'bad_request' }, { status: 400 });
    }
    const result = await requestArchiveRestore({
      instanceId: body.instanceId,
      episodeIds: [...new Set(body.episodeIds)],
      source: 'manual',
    });
    return NextResponse.json(result, { status: result.ok ? 200 : 409 });
  } catch (error) {
    return errorResponse(error, 'api/admin/archive');
  }
}