// 매일 저녁 6시(Vercel 예약 실행, vercel.json): 아직 안 끝낸 업무를 슬랙 DM으로
import { getDb } from '@/db';
import { rejectUnlessCron } from '@/server/cron';
import { sendDailyDigest, siteUrlOf, slackFromEnv } from '@/server/slack';

export async function GET(req: Request) {
  const denied = rejectUnlessCron(req);
  if (denied) return denied;
  const slack = slackFromEnv();
  if (!slack) return Response.json({ sent: 0, reason: 'SLACK_BOT_TOKEN 없음' });
  const sent = await sendDailyDigest({ db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) });
  return Response.json({ sent });
}

// 답한 뒤 이어서 하는 일(Gemini·DB)이 기본 시간 제한에 끊기지 않게
export const maxDuration = 30;
