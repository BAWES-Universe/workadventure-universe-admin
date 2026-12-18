import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-session';
import { isSuperAdmin } from '@/lib/super-admin';
import { allowedFileValue, isFileLimit } from '@/lib/file-limit-values';
import { fileValues, saveFileValue } from '@/lib/file-limits';

const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const unavailable = () => reply({ error: 'FILE_LIMITS_UNAVAILABLE' }, 503);
const refused = () => reply({ error: 'FORBIDDEN' }, 403);

export async function GET(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return refused();
    return reply({ values: await fileValues() });
  } catch {
    return unavailable();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user || !isSuperAdmin(user.email)) return refused();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 2 ||
        !isFileLimit(body.key) || !allowedFileValue(body.key, body.value)) {
      return reply({ error: 'FILE_LIMIT_INVALID' }, 400);
    }
    await saveFileValue(body.key, body.value, user.id);
    return reply({ values: await fileValues() });
  } catch {
    return unavailable();
  }
}
