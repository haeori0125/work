// 슬랙 요청 공통 처리: 서명 확인 → 처리 → 3초 안에 답하고 나머지는 답한 뒤에
import { headers } from 'next/headers';
import { after } from 'next/server';
import { getDb } from '@/db';
import { verifySlackSignature } from '@/lib/slack';
import { siteUrlOf, slackFromEnv, syncSlackMessage, type Handled, type SlackCtx } from './slack';

export async function handleSlack(req: Request, run: (body: string, ctx: SlackCtx) => Handled): Promise<Response> {
  const body = await req.text();
  const now = new Date();
  const secret = process.env.SLACK_SIGNING_SECRET ?? '';
  if (!verifySlackSignature(secret, req.headers.get('x-slack-request-timestamp'), body, req.headers.get('x-slack-signature'), now)) {
    return new Response('invalid signature', { status: 401 });
  }
  const slack = slackFromEnv();
  if (!slack) return Response.json({ response_type: 'ephemeral', text: 'Team Task에 슬랙 봇 토큰(SLACK_BOT_TOKEN)이 아직 설정되지 않았어요.' });
  // 데이터베이스는 슬랙에 답한 뒤에 연다(서버가 깨어나는 첫 요청도 3초 안에 답하도록).
  // 바로 답하는 부분(도움말·입력 오류)은 데이터베이스를 쓰지 않는다
  const ctx: SlackCtx = { db: null as unknown as SlackCtx['db'], slack, now, siteUrl: siteUrlOf(req) };
  const { reply, later } = run(body, ctx);
  if (later) after(async () => { ctx.db = await getDb(); await later(); });
  return reply ? Response.json(reply) : new Response(null, { status: 200 });
}

/** Team Task에서 업무 상태를 바꾼 뒤 슬랙 메시지도 맞추기(응답을 늦추지 않게 뒤에서, 실패해도 무시) */
export function syncSlackLater(taskId: number | (() => Promise<number | null>)): void {
  if (!process.env.SLACK_BOT_TOKEN) return;
  after(async () => {
    try {
      const slack = slackFromEnv();
      if (!slack) return;
      const id = typeof taskId === 'number' ? taskId : await taskId();
      if (!id) return;
      const h = await headers();
      const siteUrl = process.env.SITE_URL || `https://${h.get('x-forwarded-host') ?? h.get('host') ?? ''}`;
      await syncSlackMessage({ db: await getDb(), slack, now: new Date(), siteUrl }, id);
    } catch (e) { console.error('[slack sync]', e); }
  });
}
