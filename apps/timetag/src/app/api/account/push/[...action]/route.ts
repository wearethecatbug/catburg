import { handlePushRequest } from '../../../../../../backend/push/http.cjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  return handlePushRequest(request);
}

export async function PUT(request: Request): Promise<Response> {
  return handlePushRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handlePushRequest(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handlePushRequest(request);
}
