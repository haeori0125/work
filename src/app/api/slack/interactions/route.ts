// 슬랙 등록 창 제출과 메시지 버튼이 오는 곳
import { handleSlack } from '@/server/slack-route';
import { onInteraction } from '@/server/slack';

export async function POST(req: Request) {
  return handleSlack(req, (body, ctx) => onInteraction(JSON.parse(new URLSearchParams(body).get('payload') ?? '{}'), ctx));
}

// 답한 뒤 이어서 하는 일(Gemini·DB)이 기본 시간 제한에 끊기지 않게
export const maxDuration = 30;
