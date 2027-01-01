import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { onsiteDefaultsDone, onsiteItems, onsiteLectureChanges, onsiteLectures, onsiteLectureStaff, users } from '@/db/schema';
import type { Db } from '@/db/types';
import { AppError } from './errors';
import type { Change, Lecture, OnsiteDay, OnsiteItem, Slot } from './onsite-shared';
import { addDays, kstWeekday } from './time';

export { ITEM_TAGS, SLOTS, SLOT_INFO, WEEKDAYS } from './onsite-shared';
export type { Change, DayLecture, Lecture, OnsiteDay, OnsiteItem, Person, Slot } from './onsite-shared';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (d: string) => DATE_RE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const isSlot = (s: string): s is Slot => s === 'pm' || s === 'eve';
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'ko');
/** 요일 → 오후/저녁 → 지점명 순 */
const lectureOrder = (a: Lecture, b: Lecture) =>
  a.weekday - b.weekday || (a.slot === b.slot ? 0 : a.slot === 'pm' ? -1 : 1) || a.title.localeCompare(b.title, 'ko') || a.id - b.id;

export type LectureInput = { title: string; weekday: number; slot: string; startDate: string; endDate: string; staffIds: number[] };

async function checkUsers(db: Db, ids: number[]) {
  if (ids.some((x) => !Number.isInteger(x))) throw new AppError('invalid', '사람을 다시 골라 주세요');
  if (!ids.length) return;
  const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
  if (found.length !== ids.length) throw new AppError('invalid', '없는 멤버가 들어 있습니다');
}

async function clean(db: Db, input: LectureInput) {
  const title = input.title.trim();
  if (!title) throw new AppError('invalid', '지점명을 입력하세요');
  if (title.length > 30) throw new AppError('invalid', '지점명은 30자 이하로 입력하세요');
  if (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6) throw new AppError('invalid', '요일을 골라 주세요');
  if (!isSlot(input.slot)) throw new AppError('invalid', '시간대를 골라 주세요');
  if (!isDate(input.startDate) || !isDate(input.endDate)) throw new AppError('invalid', '시작일과 종료일을 골라 주세요');
  if (input.endDate < input.startDate) throw new AppError('invalid', '종료일이 시작일보다 빠릅니다');
  const staffIds = [...new Set(input.staffIds)];
  await checkUsers(db, staffIds);
  return { title, weekday: input.weekday, slot: input.slot, startDate: input.startDate, endDate: input.endDate, staffIds };
}

async function setStaff(db: Db, lectureId: number, ids: number[]) {
  await db.delete(onsiteLectureStaff).where(eq(onsiteLectureStaff.lectureId, lectureId));
  if (ids.length) await db.insert(onsiteLectureStaff).values(ids.map((userId) => ({ lectureId, userId })));
}

export async function createLecture(db: Db, input: LectureInput, now: Date): Promise<number> {
  const { staffIds, ...v } = await clean(db, input);
  const [row] = await db.insert(onsiteLectures).values({ ...v, createdAt: now }).returning({ id: onsiteLectures.id });
  await setStaff(db, row.id, staffIds);
  return row.id;
}

export async function updateLecture(db: Db, id: number, input: LectureInput): Promise<void> {
  const { staffIds, ...v } = await clean(db, input);
  const done = await db.update(onsiteLectures).set(v).where(eq(onsiteLectures.id, id)).returning({ id: onsiteLectures.id });
  if (!done.length) throw new AppError('not_found', '강의를 찾을 수 없습니다');
  await setStaff(db, id, staffIds);
}

export async function deleteLecture(db: Db, id: number): Promise<void> {
  await db.delete(onsiteLectures).where(eq(onsiteLectures.id, id));
}

/** 기간이 [from, to]와 겹치는 강의(요일·시간대·지점명 순) */
export async function listLectures(db: Db, from: string, to: string): Promise<Lecture[]> {
  const rows = await db.select().from(onsiteLectures)
    .where(and(lte(onsiteLectures.startDate, to), gte(onsiteLectures.endDate, from))).orderBy(asc(onsiteLectures.id));
  if (!rows.length) return [];
  const staff = await db.select({ lectureId: onsiteLectureStaff.lectureId, id: users.id, name: users.name })
    .from(onsiteLectureStaff).innerJoin(users, eq(users.id, onsiteLectureStaff.userId))
    .where(inArray(onsiteLectureStaff.lectureId, rows.map((r) => r.id)));
  return rows.map((r) => ({
    id: r.id, title: r.title, weekday: r.weekday, slot: r.slot, startDate: r.startDate, endDate: r.endDate,
    staff: staff.filter((s) => s.lectureId === r.id).map(({ id, name }) => ({ id, name })).sort(byName),
  })).sort(lectureOrder);
}

async function getLecture(db: Db, id: number): Promise<Lecture> {
  const [row] = await db.select().from(onsiteLectures).where(eq(onsiteLectures.id, id));
  if (!row) throw new AppError('not_found', '강의를 찾을 수 없습니다');
  return (await listLectures(db, row.startDate, row.endDate)).find((l) => l.id === id)!;
}

/**
 * 그날 그 강의의 변동을 정한다. kind=null이면 지운다(기본대로).
 * 기본 출근인 사람은 'off'만, 아닌 사람은 'on'만 의미가 있다.
 */
export async function setChange(db: Db, actorId: number, input: { lectureId: number; date: string; userId: number; kind: 'off' | 'on' | null; note?: string | null }, now: Date): Promise<void> {
  const { lectureId, date, userId, kind } = input;
  if (!isDate(date)) throw new AppError('invalid', '날짜가 올바르지 않습니다');
  const lec = await getLecture(db, lectureId);
  if (date < lec.startDate || date > lec.endDate || kstWeekday(date) !== lec.weekday) throw new AppError('invalid', '그날은 이 강의가 없습니다');
  await checkUsers(db, [userId]);
  await db.delete(onsiteLectureChanges).where(and(eq(onsiteLectureChanges.lectureId, lectureId), eq(onsiteLectureChanges.date, date), eq(onsiteLectureChanges.userId, userId)));
  if (kind === null) return;
  if (kind !== 'off' && kind !== 'on') throw new AppError('invalid', '변동 종류가 올바르지 않습니다');
  const note = input.note?.trim() || null;
  if (note && note.length > 100) throw new AppError('invalid', '메모는 100자 이하로 입력하세요');
  const inBase = lec.staff.some((p) => p.id === userId);
  if (kind === 'off' && !inBase) throw new AppError('invalid', '원래 출근이 아닌 사람은 빠짐으로 바꿀 수 없습니다');
  if (kind === 'on' && inBase) throw new AppError('invalid', '이미 이 강의 담당입니다');
  await db.insert(onsiteLectureChanges).values({ lectureId, date, userId, kind, note, createdBy: actorId, createdAt: now });
}

export async function listChanges(db: Db, from: string, to: string): Promise<Change[]> {
  const rows = await db.select({
    id: onsiteLectureChanges.id, lectureId: onsiteLectureChanges.lectureId, date: onsiteLectureChanges.date,
    kind: onsiteLectureChanges.kind, note: onsiteLectureChanges.note, title: onsiteLectures.title, slot: onsiteLectures.slot,
    uid: users.id, name: users.name,
  }).from(onsiteLectureChanges)
    .innerJoin(onsiteLectures, eq(onsiteLectures.id, onsiteLectureChanges.lectureId))
    .innerJoin(users, eq(users.id, onsiteLectureChanges.userId))
    .where(and(gte(onsiteLectureChanges.date, from), lte(onsiteLectureChanges.date, to)));
  return rows.map((r) => ({ id: r.id, lectureId: r.lectureId, title: r.title, slot: r.slot, date: r.date, kind: r.kind, note: r.note, user: { id: r.uid, name: r.name } }))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.slot === b.slot ? 0 : a.slot === 'pm' ? -1 : 1) || a.title.localeCompare(b.title, 'ko') || byName(a.user, b.user));
}

/** 날짜마다 열리는 강의와 실제 출근(담당 − 빠짐 + 추가) */
/** 모든 현강(최러기 제외)에 기본으로 붙는 할 일. 묶음(set)마다 강의·날짜에 한 번씩 넣는다 */
const isChoi = (title: string) => title.includes('최러기');
/** only: 'choi'면 최러기 수업에만, 없으면 최러기를 뺀 모든 수업에 */
export const DEFAULT_SETS: { set: number; from: string; only?: 'choi'; items: readonly { tag: string; text: string }[] }[] = [
  { set: 1, from: '2026-12-31', items: [
    { tag: '문자', text: '과제 안내' }, { tag: '문자', text: '결석생' }, { tag: '문자', text: '신규생' },
    { tag: '배포', text: '결석생 자료' }, { tag: '기타', text: '주차 등록' },
  ] },
  // 성취도 문자는 첫 주(12/31~1/6) 빼고
  { set: 2, from: '2027-01-07', items: [{ tag: '문자', text: '성취도' }] },
  { set: 3, from: '2026-12-31', items: [{ tag: '출결', text: '엑셀' }, { tag: '출결', text: '조교실 사이트' }] },
  // OMR 스캔도 시험이 없는 첫 주는 빼고
  { set: 4, from: '2027-01-07', items: [{ tag: '검사', text: 'OMR 스캔' }] },
  // 최러기 수업에는 결석생 자료만
  { set: 5, from: '2026-12-31', only: 'choi', items: [{ tag: '배포', text: '결석생 자료' }] },
];
/** 기본 할 일을 처음 넣을 때의 자리: 종류별(배포 → 시험 → 출결 → 문자 → 기타). 넣은 뒤에는 자유롭게 옮길 수 있다 */
const TAG_ORDER = ['배포', '단어 시험', '모의고사', '검사', '출결', '문자'];
const tagRank = (tag: string | null, kind: string) => {
  const t = tag ?? (kind === 'test' ? '단어 시험' : '배포'); // 종류 없는 할 일은 배포와 같이
  if (t === '기타') return 90;
  const i = t ? TAG_ORDER.indexOf(t) : -1;
  return i >= 0 ? i : 50; // 직접 적은 종류는 문자와 기타 사이
};
const DEFAULTS_FROM = '2026-12-31';

/** 강의·날짜마다 기본 할 일을 한 번만 넣는다(지운 것은 다시 안 생김) */
async function ensureDefaults(db: Db, pairs: { lectureId: number; date: string; slot: Slot; title: string }[]): Promise<void> {
  if (!pairs.length) return;
  const done = await db.select().from(onsiteDefaultsDone).where(inArray(onsiteDefaultsDone.lectureId, [...new Set(pairs.map((p) => p.lectureId))]));
  const have = new Set(done.map((d) => `${d.lectureId}|${d.date}|${d.set}`));
  const now = new Date();
  for (const p of pairs) for (const g of DEFAULT_SETS) {
    if (p.date < g.from || (g.only === 'choi') !== isChoi(p.title) || have.has(`${p.lectureId}|${p.date}|${g.set}`)) continue;
    const got = await db.insert(onsiteDefaultsDone).values({ lectureId: p.lectureId, date: p.date, set: g.set }).onConflictDoNothing().returning();
    if (!got.length) continue; // 다른 요청이 먼저 넣음
    await db.insert(onsiteItems).values(g.items.map(({ tag, text }, i) => ({
      date: p.date, slot: p.slot, kind: 'task' as const, tag, text, lectureId: p.lectureId, sort: tagRank(tag, 'task') * 100 + 50 + g.set * 5 + i, createdAt: now,
    })));
  }
}

export async function getOnsiteDays(db: Db, from: string, to: string): Promise<OnsiteDay[]> {
  const [lectures, changes] = await Promise.all([listLectures(db, from, to), listChanges(db, from, to)]);
  const pairs: { lectureId: number; date: string; slot: Slot; title: string }[] = [];
  for (let d = from < DEFAULTS_FROM ? DEFAULTS_FROM : from; d <= to; d = addDays(d, 1)) {
    const wd = kstWeekday(d);
    for (const l of lectures) if (l.weekday === wd && l.startDate <= d && d <= l.endDate) pairs.push({ lectureId: l.id, date: d, slot: l.slot, title: l.title });
  }
  await ensureDefaults(db, pairs);
  const items = await listItems(db, from, to);
  const days: OnsiteDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const wd = kstWeekday(d);
    days.push({
      date: d,
      lectures: lectures.filter((l) => l.weekday === wd && l.startDate <= d && d <= l.endDate).map((l) => {
        const here = changes.filter((c) => c.lectureId === l.id && c.date === d);
        const offIds = new Set(here.filter((c) => c.kind === 'off').map((c) => c.user.id));
        return {
          lectureId: l.id, title: l.title, slot: l.slot,
          staff: [
            ...l.staff.filter((p) => !offIds.has(p.id)).map((p) => ({ ...p, added: false })),
            ...here.filter((c) => c.kind === 'on').map((c) => ({ ...c.user, added: true, note: c.note })),
          ].sort(byName),
          off: here.filter((c) => c.kind === 'off').map((c) => ({ ...c.user, note: c.note })),
          items: items.filter((x) => x.date === d && x.slot === l.slot && (x.lectureId == null || x.lectureId === l.id)).map((x) => x.item),
        };
      }),
    });
  }
  return days;
}

// ── 강의 하위 업무(과제·시험) ─────────────────────────────
/** 날짜·시간대에 붙은 하위 업무. 그날 그 시간대 강의 아래에 보인다 */
async function listItems(db: Db, from: string, to: string): Promise<{ date: string; slot: Slot; lectureId: number | null; item: OnsiteItem }[]> {
  const rows = await db.select({
    id: onsiteItems.id, date: onsiteItems.date, slot: onsiteItems.slot, kind: onsiteItems.kind, tag: onsiteItems.tag, text: onsiteItems.text, lectureId: onsiteItems.lectureId,
    doneAt: onsiteItems.doneAt, by: users.name,
  }).from(onsiteItems).leftJoin(users, eq(users.id, onsiteItems.doneBy))
    .where(and(gte(onsiteItems.date, from), lte(onsiteItems.date, to)))
    .orderBy(asc(onsiteItems.date), asc(onsiteItems.sort), asc(onsiteItems.id));
  return rows.map((r) => ({ date: r.date, slot: r.slot, lectureId: r.lectureId, item: { id: r.id, kind: r.kind, tag: r.tag, text: r.text, done: r.doneAt ? { by: r.by, at: r.doneAt.toISOString() } : null } }));
}

/** 체크할 수 있는 사람: 관리자, 또는 그날 그 시간대 강의에 출근하는 사람 */
async function canTouchItem(db: Db, user: { id: number; role: string }, date: string, slot: Slot): Promise<boolean> {
  if (user.role === 'admin') return true;
  const [day] = await getOnsiteDays(db, date, date);
  return !!day?.lectures.some((l) => l.slot === slot && l.staff.some((p) => p.id === user.id));
}

export async function setItemDone(db: Db, user: { id: number; role: string }, itemId: number, done: boolean, now: Date): Promise<void> {
  const [it] = await db.select().from(onsiteItems).where(eq(onsiteItems.id, itemId));
  if (!it) throw new AppError('not_found', '없는 항목입니다');
  if (!(await canTouchItem(db, user, it.date, it.slot))) throw new AppError('forbidden', '그날 출근하는 사람만 체크할 수 있어요');
  await db.update(onsiteItems).set(done ? { doneBy: user.id, doneAt: now } : { doneBy: null, doneAt: null }).where(eq(onsiteItems.id, itemId));
}

export async function addItem(db: Db, input: { date: string; slot: string; kind: string; text: string; tag?: string | null }, now: Date): Promise<number> {
  const text = input.text.trim();
  const tag = input.tag?.trim() || null;
  // 목록에 없는 종류도 직접 적을 수 있다(짧게)
  if (tag && tag.length > 8) throw new AppError('invalid', '종류는 8자 이하로 적어 주세요');
  if (!isDate(input.date)) throw new AppError('invalid', '날짜가 올바르지 않습니다');
  if (!isSlot(input.slot)) throw new AppError('invalid', '시간대가 올바르지 않습니다');
  if (input.kind !== 'task' && input.kind !== 'test') throw new AppError('invalid', '종류가 올바르지 않습니다');
  if (!text) throw new AppError('invalid', '내용을 입력하세요');
  if (text.length > 100) throw new AppError('invalid', '내용은 100자 이하로 입력하세요');
  const same = await db.select({ sort: onsiteItems.sort }).from(onsiteItems).where(and(eq(onsiteItems.date, input.date), eq(onsiteItems.slot, input.slot)));
  const sort = same.reduce((m, r) => Math.max(m, r.sort + 1), 0);
  const [row] = await db.insert(onsiteItems).values({ date: input.date, slot: input.slot, kind: tag === '단어 시험' ? 'test' : input.kind, tag, text, sort, createdAt: now }).returning({ id: onsiteItems.id });
  return row.id;
}

export async function updateItem(db: Db, itemId: number, input: { text: string; tag?: string | null }): Promise<void> {
  const text = input.text.trim();
  if (!text) throw new AppError('invalid', '내용을 적어 주세요');
  if (text.length > 100) throw new AppError('invalid', '100자 이하로 적어 주세요');
  const tag = input.tag?.trim() || null;
  if (tag && tag.length > 8) throw new AppError('invalid', '종류는 8자 이하로 적어 주세요');
  const r = await db.update(onsiteItems).set({ text, tag, kind: tag === '단어 시험' ? 'test' : 'task' }).where(eq(onsiteItems.id, itemId)).returning({ id: onsiteItems.id });
  if (!r.length) throw new AppError('not_found', '없는 항목입니다');
}

/** 순서 바꾸기: 받은 순서대로 sort를 다시 매긴다 */
export async function reorderItems(db: Db, ids: number[]): Promise<void> {
  const uniq = [...new Set(ids)].slice(0, 200);
  for (const [i, id] of uniq.entries()) await db.update(onsiteItems).set({ sort: (i + 1) * 10 }).where(eq(onsiteItems.id, id));
}

export async function deleteItem(db: Db, itemId: number): Promise<void> {
  await db.delete(onsiteItems).where(eq(onsiteItems.id, itemId));
}

