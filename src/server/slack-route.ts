// 슬랙 요청 공통 처리: 서명 확인 → 처리 → 3초 안에 답하고 나머지는 답한 뒤에
import { headers } from 'next/headers';
import { after } from 'next/server';
import { getDb } from '@/db';
import { geminiFromEnv } from '@/lib/gemini';
import { verifySlackSignature } from '@/lib/slack';
import { announceChange, notifyAssigned, postSiteTask, siteUrlOf, slackFromEnv, syncSlackMessage, type Handled, type SlackCtx } from './slack';
import type { TaskDefinition } from '@/lib/tasks';

export async function handleSlack(req: Request, run: (body: string, ctx: SlackCtx) => Handled): Promise<Response> {
  const body = await req.text();
  const now = new Date();
  // 복사할 때 딸려 온 앞뒤 공백·줄바꿈은 지운다
  const secret = (process.env.SLACK_SIGNING_SECRET ?? '').trim();
  if (!verifySlackSignature(secret, req.headers.get('x-slack-request-timestamp'), body, req.headers.get('x-slack-signature'), now)) {
    // Vercel 기록에서 원인을 알 수 있게(값 자체는 남기지 않는다)
    if (!secret) console.error('[slack] 401: SLACK_SIGNING_SECRET이 이 배포에 없어요(Production에 넣고 다시 배포)');
    else if (!req.headers.get('x-slack-signature')) console.warn('[slack] 401: 슬랙 서명이 없는 요청');
    else console.warn(`[slack] 401: 서명이 맞지 않아요(Signing Secret 값 확인, 지금 값 길이 ${secret.length}자)`);
    return new Response('invalid signature', { status: 401 });
  }
  const slack = slackFromEnv();
  if (!slack) return Response.json({ response_type: 'ephemeral', text: 'Team Task에 슬랙 봇 토큰(SLACK_BOT_TOKEN)이 아직 설정되지 않았어요.' });
  // 데이터베이스는 슬랙에 답한 뒤에 연다(서버가 깨어나는 첫 요청도 3초 안에 답하도록).
  // 바로 답하는 부분(도움말·입력 오류)은 데이터베이스를 쓰지 않는다
  const ctx: SlackCtx = { db: null as unknown as SlackCtx['db'], slack, now, siteUrl: siteUrlOf(req), interpret: geminiFromEnv() };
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

/** 사이트에서 업무를 저장한 뒤: 새로 담당이 된 사람에게 DM, 슬랙에서 만든 업무면 채널 메시지도 맞추기 */
export function notifyAssignedLater(taskId: number, before: Set<number>, actorId: number, snap: TaskDefinition | null = null): void {
  if (!process.env.SLACK_BOT_TOKEN) return;
  after(async () => {
    try {
      const slack = slackFromEnv();
      if (!slack) return;
      const h = await headers();
      const siteUrl = process.env.SITE_URL || `https://${h.get('x-forwarded-host') ?? h.get('host') ?? ''}`;
      const ctx = { db: await getDb(), slack, now: new Date(), siteUrl };
      await notifyAssigned(ctx, taskId, before, actorId);
      await syncSlackMessage(ctx, taskId);
      await announceChange(ctx, taskId, snap, actorId);
    } catch (e) { console.error('[slack notify]', e); }
  });
}

/** 사이트에서 새 업무를 만든 뒤: 팀 채널에 업무 메시지 올리기(못 올리면 담당자 DM) */
export function notifyCreatedLater(taskId: number, actorId: number): void {
  if (!process.env.SLACK_BOT_TOKEN) return;
  after(async () => {
    try {
      const slack = slackFromEnv();
      if (!slack) return;
      const h = await headers();
      const siteUrl = process.env.SITE_URL || `https://${h.get('x-forwarded-host') ?? h.get('host') ?? ''}`;
      await postSiteTask({ db: await getDb(), slack, now: new Date(), siteUrl }, taskId, actorId, process.env.SLACK_DAILY_CHANNEL?.trim());
    } catch (e) { console.error('[slack notify]', e); }
  });
}
