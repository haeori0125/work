'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/db';
import { createLinkCode, unlinkSlack } from '@/lib/slack-link';
import { requireActionUser } from '@/server/session';

/** 설정 → 슬랙 연결: 10분짜리 6자리 코드 */
export async function createSlackCodeAction(): Promise<{ code: string } | { error: string }> {
  const user = await requireActionUser().catch(() => null);
  if (!user) return { error: '로그인이 필요합니다' };
  const { code } = await createLinkCode(await getDb(), user.id, new Date());
  return { code };
}

export async function unlinkSlackAction(): Promise<void> {
  const user = await requireActionUser();
  await unlinkSlack(await getDb(), { userId: user.id });
  revalidatePath('/settings');
}
