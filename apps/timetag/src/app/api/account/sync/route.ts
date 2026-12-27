import { handleSyncRequest } from '../../../../../backend/sync/http.cjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleSyncRequest(request);
}
