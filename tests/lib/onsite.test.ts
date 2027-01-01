import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/db/types';
import { addItem, createLecture, deleteItem, deleteLecture, getOnsiteDays, listChanges, listLectures, setChange, setItemDone, updateLecture } from '@/lib/onsite';
import { createTestDb } from '../helpers/db';
import { at, makeUser } from '../helpers/fixtures';

let db: Db;
let admin: number;
let a: number;
let b: number;
const NOW = at('2026-11-24T00:00:00Z');
const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);
const lec = (over: Partial<Parameters<typeof createLecture>[1]> = {}) => createLecture(db, {
  title: '러셀 강남', weekday: 2, slot: 'eve', startDate: '2026-12-01', endDate: '2026-12-31', staffIds: [], ...over,
}, NOW);
beforeEach(async () => {
  db = await createTestDb(); admin = await makeUser(db, '운영자', { role: 'admin' }); a = await makeUser(db, '영희'); b = await makeUser(db, '민수');
});

describe('onsite lectures', () => {
  it('seeds the 1–2월 고3N수 lectures from the migration', async () => {
    const list = await listLectures(db, '2027-01-01', '2027-02-28');
    expect(list.map((l) => [l.weekday, l.slot, l.title])).toEqual([
      [0, 'eve', 'MEXX'], [1, 'eve', '최상위권 러셀 기숙'], [3, 'eve', '러셀 강남'], [4, 'eve', '러셀 대치'],
      [5, 'pm', '러셀 분당'], [5, 'eve', '러셀 영통'], [6, 'pm', 'MEXX'],
    ]);
    // 2027-01-03은 일요일: MEXX 오후 하나
    expect((await getOnsiteDays(db, '2027-01-03', '2027-01-03'))[0].lectures.map((l) => l.title)).toEqual(['MEXX']);
  });

  it('shows lectures only on their weekday inside their range, with staff, off and extras', async () => {
    const id = await lec({ staffIds: [a, b] });
    await lec({ title: '러셀 대치', weekday: 2, slot: 'pm', startDate: '2026-12-10', endDate: '2026-12-20', staffIds: [b] });
    // 12/2, 12/16은 수요일
    const [d2] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(d2.lectures.map((l) => l.title)).toEqual(['러셀 강남']);
    const [d16] = await getOnsiteDays(db, '2026-12-16', '2026-12-16');
    expect(d16.lectures.map((l) => [l.slot, l.title])).toEqual([['pm', '러셀 대치'], ['eve', '러셀 강남']]);
    expect((await getOnsiteDays(db, '2026-12-03', '2026-12-03'))[0].lectures).toEqual([]);

    const extra = await makeUser(db, '지수');
    await setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: b, kind: 'off', note: '병원' }, NOW);
    await setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: extra, kind: 'on', note: '대타' }, NOW);
    const [after] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(after.lectures[0].staff.map((p) => [p.name, p.added])).toEqual([['영희', false], ['지수', true]]);
    expect(after.lectures[0].off).toEqual([{ id: b, name: '민수', note: '병원' }]);
    expect((await listChanges(db, '2026-12-01', '2026-12-31')).map((c) => [c.title, c.user.name, c.kind])).toEqual([['러셀 강남', '민수', 'off'], ['러셀 강남', '지수', 'on']]);
    await setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: b, kind: null }, NOW);
    expect((await getOnsiteDays(db, '2026-12-02', '2026-12-02'))[0].lectures[0].off).toEqual([]);
  });

  it('validates input and changes', async () => {
    expect(await codeOf(lec({ title: ' ' }))).toBe('invalid');
    expect(await codeOf(lec({ weekday: 7 }))).toBe('invalid');
    expect(await codeOf(lec({ slot: 'night' }))).toBe('invalid');
    expect(await codeOf(lec({ startDate: '2026-12-31', endDate: '2026-12-01' }))).toBe('invalid');
    expect(await codeOf(lec({ staffIds: [9999] }))).toBe('invalid');
    const id = await lec({ staffIds: [a] });
    expect(await codeOf(setChange(db, admin, { lectureId: id, date: '2026-12-03', userId: a, kind: 'off' }, NOW))).toBe('invalid'); // 목요일
    expect(await codeOf(setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: b, kind: 'off' }, NOW))).toBe('invalid');
    expect(await codeOf(setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: a, kind: 'on' }, NOW))).toBe('invalid');
    expect(await codeOf(setChange(db, admin, { lectureId: 9999, date: '2026-12-02', userId: a, kind: 'off' }, NOW))).toBe('not_found');
  });

  it('updates and deletes', async () => {
    const id = await lec({ staffIds: [a] });
    await updateLecture(db, id, { title: '러셀 분당', weekday: 5, slot: 'pm', startDate: '2026-12-01', endDate: '2026-12-15', staffIds: [b] });
    const [l] = (await listLectures(db, '2026-12-01', '2026-12-31')).filter((x) => x.id === id);
    expect(l).toMatchObject({ title: '러셀 분당', weekday: 5, slot: 'pm', endDate: '2026-12-15', staff: [{ name: '민수' }] });
    await deleteLecture(db, id);
    expect((await listLectures(db, '2026-12-01', '2026-12-31')).some((x) => x.id === id)).toBe(false);
  });
});

describe('onsite lecture sub-items (과제·시험)', () => {
  it('shows items under the lecture at that date and slot; only that day\'s staff or an admin can check them', async () => {
    const id = await lec({ staffIds: [a] }); // 수요일 저녁
    const t1 = await addItem(db, { date: '2026-12-02', slot: 'eve', kind: 'task', text: 'HUMAN 1호 - WEEK ①' }, NOW);
    const t2 = await addItem(db, { date: '2026-12-02', slot: 'eve', kind: 'test', text: '필요필수 1-150' }, NOW);
    await addItem(db, { date: '2026-12-02', slot: 'pm', kind: 'task', text: '오후 것' }, NOW); // 오후 강의가 없으니 안 보인다
    let [day] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(day.lectures[0].lectureId).toBe(id);
    expect(day.lectures[0].items.map((x) => [x.kind, x.text, x.done])).toEqual([['task', 'HUMAN 1호 - WEEK ①', null], ['test', '필요필수 1-150', null]]);
    // 출근 안 하는 사람은 못 체크, 출근하는 사람·관리자는 체크
    expect(await codeOf(setItemDone(db, { id: b, role: 'member' }, t1, true, NOW))).toBe('forbidden');
    await setItemDone(db, { id: a, role: 'member' }, t1, true, NOW);
    await setItemDone(db, { id: admin, role: 'admin' }, t2, true, NOW);
    [day] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(day.lectures[0].items.map((x) => x.done?.by)).toEqual(['영희', '운영자']);
    // 그날 대신 나온 사람도 체크할 수 있다
    await setChange(db, admin, { lectureId: id, date: '2026-12-02', userId: b, kind: 'on' }, NOW);
    await setItemDone(db, { id: b, role: 'member' }, t1, false, NOW);
    [day] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(day.lectures[0].items[0].done).toBeNull();
    await deleteItem(db, t2);
    [day] = await getOnsiteDays(db, '2026-12-02', '2026-12-02');
    expect(day.lectures[0].items).toHaveLength(1);
    expect(await codeOf(addItem(db, { date: '2026-12-02', slot: 'eve', kind: 'task', text: '  ' }, NOW))).toBe('invalid');
  });

  it('comes with the Jan–Feb 2027 schedule already loaded', async () => {
    await lec({ title: '강남', weekday: 3, slot: 'eve', startDate: '2026-12-31', endDate: '2027-02-28' });
    const [d] = await getOnsiteDays(db, '2027-01-07', '2027-01-07');
    expect(d.lectures[0].items.map((x) => `${x.kind}:${x.text}`)).toEqual(['task:HUMAN 1호 - WEEK ②', 'task:기초 151-300', 'task:결석생 자료', 'test:필요필수 1-150', 'task:OMR 스캔', 'task:엑셀', 'task:조교실 사이트', 'task:과제 안내', 'task:결석생', 'task:신규생', 'task:성취도', 'task:주차 등록']);
  });

  it('gives every lecture except 최러기 the default 문자 tasks once, only on that lecture', async () => {
    await lec({ title: '강남', weekday: 3, slot: 'eve', startDate: '2026-12-31', endDate: '2027-02-28' });
    await lec({ title: '최러기 고2', weekday: 3, slot: 'eve', startDate: '2026-12-31', endDate: '2027-02-28' });
    let [d] = await getOnsiteDays(db, '2027-01-14', '2027-01-14');
    const gn = d.lectures.find((l) => l.title === '강남')!, ch = d.lectures.find((l) => l.title === '최러기 고2')!;
    expect(gn.items.filter((x) => x.tag === '문자').map((x) => x.text)).toEqual(['과제 안내', '결석생', '신규생', '성취도']);
    expect(ch.items.some((x) => x.tag === '문자')).toBe(false);
    expect(ch.items.filter((x) => x.text === '결석생 자료').length).toBe(1); // 최러기는 결석생 자료만
    // 지운 기본 할 일은 다시 생기지 않는다
    await deleteItem(db, gn.items.find((x) => x.text === '신규생')!.id);
    [d] = await getOnsiteDays(db, '2027-01-14', '2027-01-14');
    expect(d.lectures.find((l) => l.title === '강남')!.items.filter((x) => x.tag === '문자').map((x) => x.text)).toEqual(['과제 안내', '결석생', '성취도']);
    // 첫 주에는 성취도 없음
    const [w1] = await getOnsiteDays(db, '2026-12-31', '2026-12-31');
    expect(w1.lectures.find((l) => l.title === '강남')!.items.some((x) => x.text === '성취도' || x.text === 'OMR 스캔')).toBe(false);
  });
});

