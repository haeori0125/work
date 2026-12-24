// 슬랙 /taskbot 명령어가 오는 곳
import { handleSlack } from '@/server/slack-route';
import { onCommand } from '@/server/slack';

export async function POST(req: Request) {
  return handleSlack(req, (body, ctx) => onCommand(new URLSearchParams(body), ctx));
}

// 답한 뒤 이어서 하는 일(Gemini·DB)이 기본 시간 제한에 끊기지 않게
export const maxDuration = 30;
