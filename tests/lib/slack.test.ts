import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/db/types';
import { buildTaskMessage, buildTaskModal, parseCommand, readTaskModal, verifySlackSignature } from '@/lib/slack';
import { createLinkCode, findUserBySlack, redeemLinkCode, unlinkSlack } from '@/lib/slack-link';
import { createTestDb } from '../helpers/db';
import { at, makeUser } from '../helpers/fixtures';

const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('signature', () => {
  const secret = 's3cret', body = 'command=%2Ftask&text=hi';
  const now = at('2026-12-23T00:00:00Z');
  const ts = String(Math.floor(now.getTime() / 1000));
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  it('accepts a correctly signed, fresh request', () => {
    expect(verifySlackSignature(secret, ts, body, sig, now)).toBe(true);
  });
  it('rejects a wrong signature, a changed body or an old request', () => {
    expect(verifySlackSignature(secret, ts, body, 'v0=deadbeef', now)).toBe(false);
    expect(verifySlackSignature(secret, ts, body + 'x', sig, now)).toBe(false);
    expect(verifySlackSignature(secret, ts, body, sig, at('2026-12-23T00:10:00Z'))).toBe(false);
    expect(verifySlackSignature('', ts, body, sig, now)).toBe(false);
  });
});

describe('command text', () => {
  it('understands link, unlink, help and create', () => {
    expect(parseCommand('연결 123456')).toEqual({ kind: 'link', code: '123456' });
    expect(parseCommand(' 해제 ')).toEqual({ kind: 'unlink' });
    expect(parseCommand('도움말')).toEqual({ kind: 'help' });
    expect(parseCommand('연결')).toEqual({ kind: 'help' });
    expect(parseCommand('모의고사 검수')).toEqual({ kind: 'create', title: '모의고사 검수' });
    expect(parseCommand('')).toEqual({ kind: 'create', title: '' });
  });
});

describe('modal', () => {
  const st = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { v }])) as never;
  it('fills the title and picks the requester as assignee', () => {
    const m = buildTaskModal({ title: '검수', today: '2026-12-23', members: [{ id: 1, name: '민지' }, { id: 2, name: '영희' }], me: 2, meta: { channel: 'C1', asRequest: false } });
    const blocks = m.blocks as { block_id?: string; element?: Record<string, unknown> }[];
    expect(blocks.find((b) => b.block_id === 'title')!.element!.initial_value).toBe('검수');
    expect(blocks.find((b) => b.block_id === 'who')!.element!.initial_options).toEqual([{ text: { type: 'plain_text', text: '영희' }, value: '2' }]);
    expect(JSON.parse(m.private_metadata)).toEqual({ channel: 'C1', asRequest: false });
  });
  it('reads a dated task and a period task', () => {
    expect(readTaskModal(st({ title: { value: ' 검수 ' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-24' }, who: { selected_options: [{ value: '1' }] } })))
      .toEqual({ input: { title: '검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-24', endDate: null, dueDate: null, assigneeIds: [1] } });
    const r = readTaskModal(st({ title: { value: '자료' }, kind: { selected_option: { value: 'weekly' } }, date: { selected_date: '2026-12-21' }, due: { selected_date: '2026-12-25' }, desc: { value: '메모' } }));
    expect('input' in r && [r.input.kind, r.input.dueDate, r.input.description]).toEqual(['weekly', '2026-12-25', '메모']);
  });
  it('adds part rows and reads named parts with their assignee', () => {
    const m = buildTaskModal({ title: '', today: '2026-12-23', members: [{ id: 1, name: '민지' }], me: 1, meta: { channel: 'C1', asRequest: false, parts: 2 } });
    const ids = (m.blocks as { block_id?: string }[]).map((b) => b.block_id).filter(Boolean);
    expect(ids).toEqual(expect.arrayContaining(['part0', 'partwho0', 'part1', 'partwho1', 'parts_ctl']));
    const r = readTaskModal(st({
      title: { value: 'DB' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-24' },
      part0: { value: '교육청 DB' }, partwho0: { selected_option: { value: '1' } }, part1: { value: '  ' }, part2: { value: '평가원 DB' },
    }));
    expect('input' in r && r.input.parts).toEqual([{ title: '교육청 DB', assigneeId: 1 }, { title: '평가원 DB', assigneeId: null }]);
  });
  it('points at the wrong field', () => {
    expect(readTaskModal(st({ title: { value: '' }, kind: { selected_option: { value: 'weekly' } }, date: { selected_date: '2026-12-25' }, due: { selected_date: '2026-12-21' } })))
      .toEqual({ errors: { title: '할 일을 적어 주세요', due: '마감일이 시작일보다 빨라요' } });
    expect(readTaskModal(st({ title: { value: 'x' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-25' }, due: { selected_date: '2026-12-26' } })))
      .toHaveProperty('errors.due');
  });
});

describe('message', () => {
  it('shows a done button, then undo after completing; parts tasks only open', () => {
    const base = { taskId: 7, title: '검수 <급함>', when: '12/24(목)', assignees: ['민지'], createdBy: '운영자', siteUrl: 'https://x' };
    const open = buildTaskMessage(base);
    const ids = (m: typeof open) => (m.blocks[2] as { elements: { action_id: string }[] }).elements.map((e) => e.action_id);
    expect(ids(open)).toEqual(['task_done', 'task_open']);
    expect((open.blocks[0] as { text: { text: string } }).text.text).toContain('검수 &lt;급함&gt;');
    expect(ids(buildTaskMessage({ ...base, done: { by: '민지', at: '12/24 15:00' } }))).toEqual(['task_undo', 'task_open']);
    expect(ids(buildTaskMessage({ ...base, hasParts: true }))).toEqual(['task_open']);
    const withParts = buildTaskMessage({ ...base, hasParts: true, parts: [{ title: '교육청', assignee: '민지', done: true }, { title: '평가원', assignee: null, done: false }] });
    expect((withParts.blocks[1] as { text: { text: string } }).text.text).toBe('✅ ~교육청~ · 민지\n◻️ 평가원 · 담당 없음');
    expect((withParts.blocks.at(-1) as { elements: { action_id: string }[] }).elements.map((e) => e.action_id)).toEqual(['task_open']);
  });
});

describe('linking', () => {
  let db: Db; let a: number; let b: number;
  beforeEach(async () => { db = await createTestDb(); a = await makeUser(db, '민지'); b = await makeUser(db, '영희'); });
  it('links with a fresh code once, and moves a slack account to the new owner', async () => {
    const now = at('2026-12-23T00:00:00Z');
    const { code } = await createLinkCode(db, a, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(await redeemLinkCode(db, code, 'U1', at('2026-12-23T00:05:00Z'))).toEqual({ name: '민지' });
    expect((await findUserBySlack(db, 'U1'))?.id).toBe(a);
    expect(await codeOf(redeemLinkCode(db, code, 'U1', now))).toBe('invalid'); // 한 번만
    const c2 = await createLinkCode(db, b, now);
    await redeemLinkCode(db, c2.code, 'U1', now);
    expect((await findUserBySlack(db, 'U1'))?.id).toBe(b);
    expect(await unlinkSlack(db, { slackUserId: 'U1' })).toBe(true);
    expect(await findUserBySlack(db, 'U1')).toBeNull();
  });
  it('rejects an expired code', async () => {
    const { code } = await createLinkCode(db, a, at('2026-12-23T00:00:00Z'));
    expect(await codeOf(redeemLinkCode(db, code, 'U9', at('2026-12-23T00:11:00Z')))).toBe('invalid');
  });

  it('reads list questions instead of opening the create form', () => {
    for (const t of ['지금 내가 남은 업무 뭐있어', '내 업무', '남은 거', '할 일 알려줘', '뭐 해야 돼?', 'list']) expect(parseCommand(t).kind, t).toBe('mine');
    for (const t of ['오늘', '오늘 할 일', '팀 업무', '전체']) expect(parseCommand(t), t).toEqual({ kind: 'team', days: 0 });
    for (const t of ['내일할일', '내일 할 일 뭐 있어?', '내일 업무', '내일']) expect(parseCommand(t), t).toEqual({ kind: 'team', days: 1 });
    expect(parseCommand('모레 일정')).toEqual({ kind: 'team', days: 2 });
    for (const t of ['모의고사 검수', '오늘 회의록 정리', '내지 디자인']) expect(parseCommand(t).kind, t).toBe('create');
    for (const t of ['검수 완료', '검수 끝났어', '검수를 완료했어요', '검수 다 했어', '완료 검수']) expect(parseCommand(t), t).toEqual({ kind: 'done', query: '검수' });
    expect(parseCommand('온라인 QnA 끝냈어!')).toEqual({ kind: 'done', query: '온라인 QnA' });
    for (const t of ['삭제', '업무 삭제', '삭제 업무']) expect(parseCommand(t), t).toEqual({ kind: 'delete', query: '' });
    for (const t of ['삭제 검수', '검수 삭제해 줘', '검수 지워 줘', '검수를 삭제']) expect(parseCommand(t), t).toEqual({ kind: 'delete', query: '검수' });
  });
});
