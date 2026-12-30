// 매주 수요일 밤 10시(Vercel 예약 실행, vercel.json): 다음 날(목)부터 수요일까지 현장 강의 출근을 행정업무 채널(SLACK_ADMIN_CHANNEL)에
import { getDb } from '@/db';
import { rejectUnlessCron } from '@/server/cron';
import { siteUrlOf, slackFromEnv } from '@/server/slack';
import { sendWeeklyOnsite } from '@/server/slack-more';

export async function GET(req: Request) {
  const denied = rejectUnlessCron(req);
  if (denied) return denied;
  const slack = slackFromEnv();
  if (!slack) return Response.json({ posted: false, reason: 'SLACK_BOT_TOKEN 없음' });
  const channel = process.env.SLACK_ADMIN_CHANNEL?.trim();
  if (!channel) {
    console.error('[slack weekly onsite] SLACK_ADMIN_CHANNEL(올릴 채널 ID)이 없어요');
    return Response.json({ posted: false, reason: 'SLACK_ADMIN_CHANNEL 없음' });
  }
  const ctx = { db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) };
  const posted = await sendWeeklyOnsite(ctx, channel);
  return Response.json({ posted });
}

export const maxDuration = 30;
