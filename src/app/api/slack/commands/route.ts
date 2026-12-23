// 슬랙 /task 명령어가 오는 곳
import { handleSlack } from '@/server/slack-route';
import { onCommand } from '@/server/slack';

export async function POST(req: Request) {
  return handleSlack(req, (body, ctx) => onCommand(new URLSearchParams(body), ctx));
}
