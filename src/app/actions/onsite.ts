'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/db';
import { addItem, createLecture, deleteItem, reorderItems, updateItem, deleteLecture, setChange, setItemDone, updateLecture, type LectureInput } from '@/lib/onsite';
import { AppError } from '@/lib/errors';
import { requireActionAdmin, requireActionUser } from '@/server/session';
import { runAction, type ActionResult } from './result';
import { redrawMorningLater } from '@/server/slack-route';

// 화면을 새로 그리고, 오늘 아침 슬랙 글(현장 강의·할 일)도 맞춘다
const done = () => { revalidatePath('/', 'layout'); redrawMorningLater(); };

export async function saveLectureAction(id: number | null, input: LectureInput): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionAdmin();
    const db = await getDb();
    if (id) await updateLecture(db, id, input);
    else await createLecture(db, input, new Date());
    done();
  });
}

export async function deleteLectureAction(id: number): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionAdmin();
    await deleteLecture(await getDb(), id);
    done();
  });
}

export async function setChangeAction(input: { lectureId: number; date: string; userId: number; kind: 'off' | 'on' | null; note?: string | null }): Promise<ActionResult> {
  return runAction(async () => {
    const admin = await requireActionAdmin();
    await setChange(await getDb(), admin.id, input, new Date());
    done();
  });
}

/** 변동 한 번에: 빠지는 사람 · 대신 나오는 사람(둘 중 하나만 있어도 됨) · 사유 */
export async function saveChangeAction(input: { lectureId: number; date: string; offUserId: number | null; onUserIds: number[]; note: string }): Promise<ActionResult> {
  return runAction(async () => {
    const admin = await requireActionAdmin();
    if (!input.offUserId && !input.onUserIds.length) throw new AppError('invalid', '빠지는 사람이나 대신 나오는 사람을 골라 주세요');
    const db = await getDb();
    const now = new Date();
    if (input.offUserId) await setChange(db, admin.id, { lectureId: input.lectureId, date: input.date, userId: input.offUserId, kind: 'off', note: input.note }, now);
    for (const id of new Set(input.onUserIds)) await setChange(db, admin.id, { lectureId: input.lectureId, date: input.date, userId: id, kind: 'on', note: input.note }, now);
    done();
  });
}

/** 강의 하위 업무 체크/해제: 관리자 또는 그날 출근하는 사람 */
export async function setOnsiteItemDoneAction(itemId: number, isDone: boolean): Promise<ActionResult> {
  return runAction(async () => {
    const user = await requireActionUser();
    await setItemDone(await getDb(), user, itemId, isDone, new Date());
    done();
  });
}

/** 할 일 추가는 누구나 */
export async function addOnsiteItemAction(input: { date: string; slot: string; kind: string; text: string; tag?: string | null }): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionUser();
    await addItem(await getDb(), input, new Date());
    done();
  });
}

/** 고치기·지우기도 누구나 */
export async function updateOnsiteItemAction(itemId: number, input: { text: string; tag?: string | null }): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionUser();
    await updateItem(await getDb(), itemId, input);
    done();
  });
}

export async function reorderOnsiteItemsAction(ids: number[]): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionUser();
    if (!Array.isArray(ids) || ids.some((x) => !Number.isInteger(x))) throw new AppError('invalid', '순서가 올바르지 않습니다');
    await reorderItems(await getDb(), ids);
    done();
  });
}

export async function deleteOnsiteItemAction(itemId: number): Promise<ActionResult> {
  return runAction(async () => {
    await requireActionUser();
    await deleteItem(await getDb(), itemId);
    done();
  });
}

