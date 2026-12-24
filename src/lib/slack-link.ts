// 슬랙 계정 ↔ Team Task 계정 연결. 설정에서 6자리 코드를 받아 슬랙에 `/taskbot 연결 코드` 로 입력한다.
import { randomInt } from 'node:crypto';
import { and, eq, gt, lt } from 'drizzle-orm';
import { slackLinkCodes, users } from '@/db/schema';
import type { Db } from '@/db/types';
import { AppError } from './errors';

const CODE_MINUTES = 10;

/** 새 연결 코드(이 사람의 이전 코드는 지운다). 10분 동안 쓸 수 있다 */
export async function createLinkCode(db: Db, userId: number, now: Date): Promise<{ code: string; expiresAt: Date }> {
  await db.delete(slackLinkCodes).where(eq(slackLinkCodes.userId, userId));
  await db.delete(slackLinkCodes).where(lt(slackLinkCodes.expiresAt, now));
  const expiresAt = new Date(now.getTime() + CODE_MINUTES * 60_000);
  for (let i = 0; i < 5; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const rows = await db.insert(slackLinkCodes).values({ code, userId, expiresAt }).onConflictDoNothing().returning({ code: slackLinkCodes.code });
    if (rows.length) return { code, expiresAt };
  }
  throw new AppError('busy', '잠시 뒤 다시 시도해 주세요');
}

/** 슬랙에서 받은 코드로 연결. 다른 Team Task 계정에 연결돼 있던 슬랙 계정이면 옮겨 온다 */
export async function redeemLinkCode(db: Db, code: string, slackUserId: string, now: Date): Promise<{ name: string }> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ userId: slackLinkCodes.userId }).from(slackLinkCodes)
      .where(and(eq(slackLinkCodes.code, code), gt(slackLinkCodes.expiresAt, now)));
    if (!row) throw new AppError('invalid', '코드가 맞지 않거나 시간이 지났어요. Team Task 설정에서 새 코드를 받아 주세요');
    const [user] = await tx.select({ id: users.id, name: users.name, status: users.status }).from(users).where(eq(users.id, row.userId));
    if (!user || user.status !== 'active') throw new AppError('invalid', '사용할 수 없는 계정이에요');
    await tx.update(users).set({ slackUserId: null }).where(eq(users.slackUserId, slackUserId));
    await tx.update(users).set({ slackUserId }).where(eq(users.id, user.id));
    await tx.delete(slackLinkCodes).where(eq(slackLinkCodes.userId, user.id));
    return { name: user.name };
  });
}

export async function unlinkSlack(db: Db, where: { slackUserId: string } | { userId: number }): Promise<boolean> {
  const rows = await db.update(users).set({ slackUserId: null })
    .where('slackUserId' in where ? eq(users.slackUserId, where.slackUserId) : eq(users.id, where.userId))
    .returning({ id: users.id });
  return rows.length > 0;
}

/** 슬랙 계정으로 Team Task 사람 찾기(사용 중인 계정만) */
export async function findUserBySlack(db: Db, slackUserId: string): Promise<{ id: number; name: string; role: 'member' | 'admin' } | null> {
  const [u] = await db.select({ id: users.id, name: users.name, role: users.role, status: users.status }).from(users)
    .where(eq(users.slackUserId, slackUserId));
  return u && u.status === 'active' ? { id: u.id, name: u.name, role: u.role } : null;
}

export async function isSlackLinked(db: Db, userId: number): Promise<boolean> {
  const [u] = await db.select({ s: users.slackUserId }).from(users).where(eq(users.id, userId));
  return !!u?.s;
}
