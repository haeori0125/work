// 슬랙 이벤트(봇 DM에 쓴 글)가 오는 곳
import { handleSlack } from '@/server/slack-route';
import { onEvent } from '@/server/slack';

export async function POST(req: Request) {
  // 슬랙은 3초 안에 답을 못 받으면 같은 글을 다시 보낸다: 다시 온 것은 받기만 하고 답은 한 번만
  if (req.headers.get('x-slack-retry-num')) return new Response(null, { status: 200 });
  return handleSlack(req, (body, ctx) => onEvent(JSON.parse(body || '{}'), ctx));
}
