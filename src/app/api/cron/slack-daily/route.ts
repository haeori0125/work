// 매일 저녁 6시(Vercel 예약 실행, vercel.json): 아직 안 끝낸 업무를 슬랙 DM으로
import { getDb } from '@/db';
import { sendDailyDigest, siteUrlOf, slackFromEnv } from '@/server/slack';

export async function GET(req: Request) {
  // Vercel이 CRON_SECRET을 Authorization 헤더로 붙여 보낸다. 없거나 다르면 거절(아무나 알림을 보내지 못하게)
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return new Response('unauthorized', { status: 401 });
  const slack = slackFromEnv();
  if (!slack) return Response.json({ sent: 0, reason: 'SLACK_BOT_TOKEN 없음' });
  const sent = await sendDailyDigest({ db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) });
  return Response.json({ sent });
}
