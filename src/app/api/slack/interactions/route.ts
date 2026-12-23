// 슬랙 등록 창 제출과 메시지 버튼이 오는 곳
import { handleSlack } from '@/server/slack-route';
import { onInteraction } from '@/server/slack';

export async function POST(req: Request) {
  return handleSlack(req, (body, ctx) => onInteraction(JSON.parse(new URLSearchParams(body).get('payload') ?? '{}'), ctx));
}
