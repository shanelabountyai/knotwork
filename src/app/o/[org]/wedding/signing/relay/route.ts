import { notFound } from 'next/navigation';
import { NextResponse } from 'next/server';
import { requireOrg } from '@/core/authz/guards';
import { env } from '@/core/env';
import { isSameOrigin } from '@/core/http';
import { isPartner } from '@/lib/knotwork/access';
import { relay } from '@/lib/knotwork/signing/relay';

// The localhost-only signing relay (Shane's answer 3; src/lib/knotwork/signing/relay.ts). It exists only where the
// database host is literally localhost or 127.0.0.1, VERCEL is unset and the request itself was addressed to localhost; anywhere else this is a 404 and the request
// body, which carries a partner's password, is never read. Signed-in, same-origin, partners only; the login it opens
// is the signed-in person's own and the workspace is the one in the URL.
export async function POST(req: Request, { params }: { params: Promise<{ org: string }> }) {
  const ctx = await requireOrg((await params).org);
  if (!isSameOrigin(req.headers)) return new NextResponse('Forbidden', { status: 403 });
  const answer = await relay(env.DATABASE_URL, process.env, { userId: ctx.userId, orgId: ctx.orgId, isPartner: isPartner(ctx.role), host: req.headers.get('host') }, () => req.json());
  if (answer.status === 404) notFound();
  if (answer.status !== 200) return new NextResponse('Bad request', { status: 400 });
  return NextResponse.json(answer.body, { headers: { 'Cache-Control': 'no-store' } });
}
