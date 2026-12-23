// 매일 저녁 6시(Vercel 예약 실행, vercel.json): 아직 안 끝낸 업무를 슬랙 DM으로
import { getDb } from '@/db';
import { sendDailyDigest, siteUrlOf, slackFromEnv } from '@/server/slack';

export async function GET(req: Request) {
  // Vercel이 CRON_SECRET을 Authorization 헤더로 붙여 보낸다. 없거나 다르면 거절(아무나 알림을 보내지 못하게)
  const secret = process.env.CRON_SECRET?.trim();
  const auth = req.headers.get('authorization')?.trim() ?? '';
  if (!secret || auth !== `Bearer ${secret}`) {
    // Vercel 기록에서 원인을 알 수 있게(값 자체는 남기지 않는다)
    if (!secret) console.error('[cron] 401: CRON_SECRET이 이 배포에 없어요(Production에 넣고 다시 배포)');
    else if (!auth) console.warn('[cron] 401: 비밀값 없이 온 요청(Vercel 예약 실행이 아니거나, CRON_SECRET을 넣은 뒤 다시 배포 안 함)');
    else console.warn('[cron] 401: 비밀값이 달라요(CRON_SECRET을 바꿨다면 다시 배포)');
    return new Response('unauthorized', { status: 401 });
  }
  const slack = slackFromEnv();
  if (!slack) return Response.json({ sent: 0, reason: 'SLACK_BOT_TOKEN 없음' });
  const sent = await sendDailyDigest({ db: await getDb(), slack, now: new Date(), siteUrl: siteUrlOf(req) });
  return Response.json({ sent });
}
