// 매일 아침 9시(Vercel 예약 실행, vercel.json): 오늘 팀 전체 할 일을 슬랙 채널(SLACK_DAILY_CHANNEL)에,
// 목요일이면 이번 주 현장 강의 출근을 행정업무 채널(SLACK_ADMIN_CHANNEL)에
import { getDb } from '@/db';
import { rejectUnlessCron } from '@/server/cron';
import { sendMorningPost, siteUrlOf, slackFromEnv } from '@/server/slack';
import { sendWeeklyOnsite } from '@/server/slack-more';

export async function GET(req: Request) {
  const denied = rejectUnlessCron(req);
  if (denied) return denied;
  const slack = slackFromEnv();
  if (!slack) return Response.json({ posted: 0, reason: 'SLACK_BOT_TOKEN 없음' });
  const channel = process.env.SLACK_DAILY_CHANNEL?.trim();
  if (!channel) {
    console.error('[slack morning] SLACK_DAILY_CHANNEL(올릴 채널 ID)이 없어요');
    return Response.json({ posted: 0, reason: 'SLACK_DAILY_CHANNEL 없음' });
  }
  const ctx = { db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) };
  const posted = await sendMorningPost(ctx, channel);
  // 매주 목요일: 이번 주(목~수) 현장 강의 출근을 행정업무 채널(SLACK_ADMIN_CHANNEL)에
  const admin = process.env.SLACK_ADMIN_CHANNEL?.trim();
  const weekly = admin ? await sendWeeklyOnsite(ctx, admin).catch((e) => { console.error('[slack weekly onsite]', e); return false; }) : false;
  return Response.json({ posted, weekly });
}

// 답한 뒤 이어서 하는 일(Gemini·DB)이 기본 시간 제한에 끊기지 않게
export const maxDuration = 30;
