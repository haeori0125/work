// Vercel 예약 실행 확인: Vercel이 CRON_SECRET을 Authorization 헤더로 붙여 보낸다.
// 없거나 다르면 거절(아무나 알림을 보내지 못하게). 거절하면 401 응답, 통과하면 null
export function rejectUnlessCron(req: Request): Response | null {
  const secret = process.env.CRON_SECRET?.trim();
  const auth = req.headers.get('authorization')?.trim() ?? '';
  if (secret && auth === `Bearer ${secret}`) return null;
  // Vercel 기록에서 원인을 알 수 있게(값 자체는 남기지 않는다)
  if (!secret) console.error('[cron] 401: CRON_SECRET이 이 배포에 없어요(Production에 넣고 다시 배포)');
  else if (!auth) console.warn('[cron] 401: 비밀값 없이 온 요청(Vercel 예약 실행이 아니거나, CRON_SECRET을 넣은 뒤 다시 배포 안 함)');
  else console.warn('[cron] 401: 비밀값이 달라요(CRON_SECRET을 바꿨다면 다시 배포)');
  return new Response('unauthorized', { status: 401 });
}
