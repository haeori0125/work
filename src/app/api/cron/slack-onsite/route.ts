// 매주 목요일 아침 9시(Vercel 예약 실행, vercel.json): 그날(목)부터 수요일까지 현장 강의 출근을 슬랙을 연결한 팀원 모두에게 DM으로
import { getDb } from '@/db';
import { rejectUnlessCron } from '@/server/cron';
import { siteUrlOf, slackFromEnv } from '@/server/slack';
import { sendWeeklyOnsite } from '@/server/slack-more';

export async function GET(req: Request) {
  const denied = rejectUnlessCron(req);
  if (denied) return denied;
  const slack = slackFromEnv();
  if (!slack) return Response.json({ sent: 0, reason: 'SLACK_BOT_TOKEN 없음' });
  const ctx = { db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) };
  const sent = await sendWeeklyOnsite(ctx);
  return Response.json({ sent });
}

export const maxDuration = 30;
