import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { tasks, users } from '@/db/schema';
import type { Db } from '@/db/types';
import { listPendingRequests } from '@/lib/requests';
import { createLinkCode } from '@/lib/slack-link';
import { getOneOffOccurrence, setStatus } from '@/lib/tasks';
import { notifyAssigned, onCommand, onEvent, onInteraction, sendDailyDigest, sendMorningPost, syncSlackMessage, type SlackClient, type SlackCtx } from '@/server/slack';
import { createTask, listTaskDefinitions } from '@/lib/tasks';
import { addItem, createLecture, getOnsiteDays, setChange } from '@/lib/onsite';
import { sendWeeklyOnsite } from '@/server/slack-more';
import { createTestDb } from '../helpers/db';
import { at, makeUser } from '../helpers/fixtures';

type Call = { method: string; body: Record<string, unknown> };
let db: Db; let admin: number; let member: number;
let calls: Call[]; let responses: { url: string; body: Record<string, unknown> }[];
let ctx: SlackCtx;
// 기본은 '/task 질문 글을 채널에 못 올리는 곳'(나에게만 답) — 스레드 답은 따로 확인
let threads = false;
const isQuestion = (method: string, body: Record<string, unknown>) => method === 'chat.postMessage' && !body.thread_ts && String(body.text).startsWith('/taskbot ');

const fake = (overrides: Record<string, Record<string, unknown>> = {}): SlackClient => ({
  call: async (method, body) => {
    if (!threads && isQuestion(method, body)) return { ok: false, error: 'not_in_channel' } as never;
    calls.push({ method, body });
    return { ok: true, channel: body.channel, ts: '111.222', ...(overrides[method] ?? {}) } as never;
  },
  respond: async (url, body) => { responses.push({ url, body }); },
});
const run = async (h: { reply: unknown; later?: () => Promise<void> }) => { await h.later?.(); return h.reply; };
const cmd = (o: Record<string, string>) => new URLSearchParams({ user_id: 'UADMIN', channel_id: 'C1', trigger_id: 'T1', response_url: 'https://hooks.slack.com/x', text: '', ...o });
const state = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { v }]));
const submit = (user: string, values: Record<string, unknown>, meta: { channel: string; thread?: string; asRequest: boolean } = { channel: 'C1', asRequest: false }) => ({
  type: 'view_submission', user: { id: user }, view: { callback_id: 'task_create', private_metadata: JSON.stringify(meta), state: { values: state(values) } },
});

beforeEach(async () => {
  db = await createTestDb();
  admin = await makeUser(db, '운영자', { role: 'admin' });
  member = await makeUser(db, '민지');
  calls = []; responses = []; threads = false;
  ctx = { db, slack: fake(), now: at('2026-12-23T01:00:00Z'), siteUrl: 'https://team.example' };
  // 두 사람 다 슬랙 연결
  for (const [id, su] of [[admin, 'UADMIN'], [member, 'UMEM']] as const) {
    const { code } = await createLinkCode(db, id, ctx.now);
    await run(onCommand(cmd({ user_id: su, text: `연결 ${code}` }), ctx));
  }
  calls = []; responses = [];
});

describe('slack /task', () => {
  it('answers help right away and tells unlinked people how to connect', async () => {
    expect(await run(onCommand(cmd({ text: '도움말' }), ctx))).toMatchObject({ response_type: 'ephemeral' });
    await run(onCommand(cmd({ user_id: 'UNOBODY', text: '검수' }), ctx));
    expect(responses[0].body.text).toContain('슬랙 연결');
    expect(calls).toEqual([]);
  });

  it('says it did not understand a question-like phrase instead of opening the modal', async () => {
    await run(onCommand(cmd({ text: '이거 어떻게 하는 거야?' }), ctx));
    expect(calls.map((c) => c.method)).not.toContain('views.open');
    const body = JSON.stringify(responses.at(-1)!.body);
    expect(body).toContain('잘 못 알아들었어요');
    expect(body).toContain('open_create');
  });

  it('opens the modal; admin creates a task and is told privately (nothing in the channel)', async () => {
    await run(onCommand(cmd({ text: '모의고사 검수' }), ctx));
    expect(calls[0].method).toBe('views.open');
    const view = calls[0].body.view as { private_metadata: string; title: { text: string } };
    expect(JSON.parse(view.private_metadata)).toEqual({ channel: 'C1', asRequest: false });
    calls = [];
    const reply = await run(onInteraction(submit('UADMIN', {
      title: { value: '모의고사 검수' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-24' },
      who: { selected_options: [{ value: String(member) }] },
    }) as never, ctx));
    expect(reply).toBeNull();
    expect(calls[0]).toMatchObject({ method: 'chat.postEphemeral', body: { channel: 'C1', user: 'UADMIN' } });
    expect(String(calls[0].body.text)).toContain('등록했어요');
    expect(calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'C1')).toEqual([]);
    const [t] = await db.select().from(tasks);
    expect([t.title, t.startDate, t.slackChannel, t.slackTs]).toEqual(['모의고사 검수', '2026-12-24', null, null]);
    expect((await getOneOffOccurrence(db, t.id))?.assignees.map((a) => a.name)).toEqual(['민지']);
    // @taskbot 으로 물어본 스레드에서 등록하면: 그 스레드에만 '등록했어요'
    calls = [];
    await run(onInteraction(submit('UADMIN', { title: { value: '스레드 업무' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-24' } }, { channel: 'C1', thread: '5.5', asRequest: false }) as never, ctx));
    expect(calls[0]).toMatchObject({ method: 'chat.postMessage', body: { channel: 'C1', thread_ts: '5.5' } });
    expect(String(calls[0].body.text)).toContain('스레드 업무');
  });

  it('shows field errors without creating anything', async () => {
    const reply = await run(onInteraction(submit('UADMIN', { title: { value: '' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-24' } }) as never, ctx));
    expect(reply).toEqual({ response_action: 'errors', errors: { title: '할 일을 적어 주세요' } });
    expect(await db.select().from(tasks)).toEqual([]);
  });

  it('turns a member submission into a request for the admin', async () => {
    await run(onCommand(cmd({ user_id: 'UMEM', text: '자료 정리' }), ctx));
    expect(JSON.parse((calls[0].body.view as { private_metadata: string }).private_metadata).asRequest).toBe(true);
    calls = [];
    await run(onInteraction(submit('UMEM', { title: { value: '자료 정리' }, kind: { selected_option: { value: 'weekly' } }, date: { selected_date: '2026-12-21' }, due: { selected_date: '2026-12-25' } }, { channel: 'C1', asRequest: true }) as never, ctx));
    expect(await db.select().from(tasks)).toEqual([]);
    const [r] = await listPendingRequests(db);
    expect([r.title, r.spec?.dueDate, r.requesterName]).toEqual(['자료 정리', '2026-12-25', '민지']);
    // 채널 본문에는 안 올리고 본인에게만
    expect(calls[0]).toMatchObject({ method: 'chat.postEphemeral', body: { channel: 'C1', user: 'UMEM' } });
    expect(String(calls[0].body.text)).toContain('자료 정리');
    expect(String(calls[0].body.text)).toContain('요청을 보냈어요');
  });

  it('done and undo buttons check the task and redraw the message; app changes update slack too', async () => {
    await run(onInteraction(submit('UADMIN', { title: { value: '검수' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-23' } }) as never, ctx));
    const [t] = await db.select().from(tasks);
    const press = (id: string) => ({ type: 'block_actions', user: { id: 'UMEM' }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: id, value: String(t.id) }] });
    await run(onInteraction(press('task_done') as never, ctx));
    expect((await getOneOffOccurrence(db, t.id))?.status).toBe('done');
    const redrawn = responses.at(-1)!.body as { replace_original: boolean; blocks: { elements?: { action_id: string }[] }[] };
    expect(redrawn.replace_original).toBe(true);
    expect(redrawn.blocks[2].elements!.map((e) => e.action_id)).toEqual(['task_undo', 'task_open']);
    await run(onInteraction(press('task_undo') as never, ctx));
    expect((await getOneOffOccurrence(db, t.id))?.status).toBe('todo');
    // Team Task 화면에서 완료 → 슬랙 메시지 고치기
    calls = [];
    await db.update(tasks).set({ slackChannel: 'C1', slackTs: '111.222' }).where(eq(tasks.id, t.id)); // 예전에 채널에 올린 업무
    await setStatus(db, admin, t.id, '2026-12-23', 'done', at('2026-12-23T03:00:00Z'));
    await syncSlackMessage(ctx, t.id);
    expect(calls[0]).toMatchObject({ method: 'chat.update', body: { channel: 'C1', ts: '111.222' } });
  });

  it('adds a part row in the open modal, and a task with parts lists them in the message', async () => {
    const view = { id: 'V1', hash: 'H1', callback_id: 'task_create', private_metadata: JSON.stringify({ channel: 'C1', asRequest: false }), state: { values: state({ title: { value: 'DB 정리' } }) } };
    await run(onInteraction({ type: 'block_actions', user: { id: 'UADMIN' }, view, actions: [{ action_id: 'add_part' }] } as never, ctx));
    expect(calls[0]).toMatchObject({ method: 'views.update', body: { view_id: 'V1', hash: 'H1' } });
    const updated = calls[0].body.view as { private_metadata: string; blocks: { block_id?: string }[] };
    expect(JSON.parse(updated.private_metadata).parts).toBe(1);
    expect(updated.blocks.some((b) => b.block_id === 'part0')).toBe(true);
    calls = [];
    await run(onInteraction(submit('UADMIN', {
      title: { value: 'DB 정리' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-23' },
      part0: { value: '교육청' }, partwho0: { selected_option: { value: String(member) } },
    }) as never, ctx));
    const [t] = await db.select().from(tasks);
    expect((await getOneOffOccurrence(db, t.id))?.parts.map((x) => [x.title, x.assignee?.name])).toEqual([['교육청', '민지']]);
    // 예전에 채널에 올린 업무 메시지라면 파트가 보인다
    calls = [];
    await db.update(tasks).set({ slackChannel: 'C1', slackTs: '111.222' }).where(eq(tasks.id, t.id));
    await syncSlackMessage(ctx, t.id);
    const posted = calls[0].body as { blocks: { type: string; text?: { text: string }; elements?: { action_id: string; value?: string }[] }[] };
    expect(posted.blocks[1].text!.text).toContain('교육청 · <@UMEM>');
    // 파트마다 체크 버튼
    const btns = posted.blocks.at(-1)!.elements!;
    expect(btns.map((e) => e.action_id)).toEqual(['part_done:0', 'task_open']);
    // 누르면 파트가 체크되고(파트가 다 끝나 업무도 완료), 채널 메시지가 바뀐다
    calls = [];
    await run(onInteraction({ type: 'block_actions', user: { id: 'UMEM' }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'part_done:0', value: btns[0].value }] } as never, ctx));
    const occ = await getOneOffOccurrence(db, t.id);
    expect(occ?.parts[0].status).toBe('done');
    expect(occ?.status).toBe('done');
    const upd = calls.find((c) => c.method === 'chat.update')!;
    expect(JSON.stringify(upd.body)).toContain('part_undo:0');
  });

  it('lists show a parts button that opens part checks; "검수 완료" on a parts task shows them too', async () => {
    const id = await createTask(db, admin, { title: '모의고사 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [], parts: [{ title: '1~5번', assigneeId: member }, { title: '6~10번', assigneeId: admin }] });
    responses = [];
    await run(onCommand(cmd({ user_id: 'UMEM', text: '오늘' }), ctx));
    const list = JSON.stringify(responses.at(-1)!.body);
    expect(list).toContain('parts_open');
    responses = [];
    await run(onInteraction({ type: 'block_actions', user: { id: 'UMEM' }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'parts_open:0', value: `${id}|2026-12-23` }] } as never, ctx));
    const box = responses.at(-1)!.body as { blocks: { elements?: { action_id: string; value: string }[] }[] };
    expect(JSON.stringify(box)).toContain('파트 0/2 끝');
    const first = box.blocks.flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'part_done:0')!;
    responses = [];
    await run(onInteraction({ type: 'block_actions', user: { id: 'UMEM' }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'part_done:0', value: first.value }] } as never, ctx));
    expect(JSON.stringify(responses.at(-1)!.body)).toContain('파트 1/2 끝');
    expect((await getOneOffOccurrence(db, id))?.status).not.toBe('done');
    // "검수 완료": 파트가 있는 업무 하나면 파트 체크 창
    responses = [];
    await run(onCommand(cmd({ user_id: 'UMEM', text: '검수 완료' }), ctx));
    expect(JSON.stringify(responses.at(-1)!.body)).toContain('part_done:1');
  });

  it('falls back to a DM when the bot is not in the channel', async () => {
    ctx.slack = fake({ 'chat.postEphemeral': { ok: false, error: 'not_in_channel' } });
    await run(onInteraction(submit('UADMIN', { title: { value: '검수' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-23' } }) as never, ctx));
    expect(calls.map((c) => c.body.channel)).toEqual(['C1', 'UADMIN']);
  });

  it('tells linked assignees by DM (not in the channel)', async () => {
    await run(onInteraction(submit('UADMIN', {
      title: { value: '검수' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-23' },
      who: { selected_options: [{ value: String(member) }] },
    }) as never, ctx));
    expect(calls.some((c) => c.method === 'chat.postMessage' && c.body.channel === 'UMEM' && JSON.stringify(c.body).includes('검수'))).toBe(true);
    expect(calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'C1')).toEqual([]);
  });

  it('/task 수정: pick a task, edit it keeping part ids; members send an edit request', async () => {
    const id = await createTask(db, admin, { title: 'DB 정리', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-24', endDate: null, assigneeIds: [], parts: [{ title: '교육청', assigneeId: member }] });
    await run(onCommand(cmd({ text: '수정' }), ctx));
    const pick = calls[0].body.view as { callback_id: string; blocks: { elements?: { options: { value: string }[] }[] }[] };
    expect(pick.callback_id).toBe('task_pick');
    calls = [];
    const pickView = { id: 'V2', hash: 'H2', callback_id: 'task_pick', private_metadata: JSON.stringify({ channel: 'C1' }), state: { values: {} } };
    await run(onInteraction({ type: 'block_actions', user: { id: 'UADMIN' }, view: pickView, actions: [{ action_id: 'pick_task', selected_option: { value: String(id) } }] } as never, ctx));
    const edit = calls[0].body.view as { callback_id: string; private_metadata: string };
    expect(edit.callback_id).toBe('task_edit');
    const meta = JSON.parse(edit.private_metadata);
    const [def] = await listTaskDefinitions(db);
    expect(meta).toMatchObject({ taskId: id, parts: 1, partIds: [def.parts[0].id] });
    calls = [];
    const editSubmit = (user: string, asRequest: boolean) => ({
      type: 'view_submission', user: { id: user },
      view: { callback_id: 'task_edit', private_metadata: JSON.stringify({ ...meta, asRequest }), state: { values: state({
        title: { value: 'DB 정리(수정)' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-26' },
        part0: { value: '교육청 DB' }, partwho0: { selected_option: { value: String(admin) } },
      }) } },
    });
    await run(onInteraction(editSubmit('UADMIN', false) as never, ctx));
    const [after] = await listTaskDefinitions(db);
    expect([after.title, after.startDate, after.parts[0].id, after.parts[0].title]).toEqual(['DB 정리(수정)', '2026-12-26', def.parts[0].id, '교육청 DB']);
    // 멤버는 수정 요청으로
    await run(onCommand(cmd({ user_id: 'UMEM', text: '수정 정리' }), ctx));
    expect((calls.at(-1)!.body.view as { callback_id: string }).callback_id).toBe('task_edit'); // 하나만 찾아져서 바로 수정 창
    await run(onInteraction(editSubmit('UMEM', true) as never, ctx));
    const [req] = await listPendingRequests(db);
    expect([req.editOf, req.requesterName]).toEqual([id, '민지']);
  });

  it('DMs people newly assigned from the site, not the one who assigned', async () => {
    const id = await createTask(db, admin, { title: '청소', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-24', endDate: null, assigneeIds: [member, admin] });
    await notifyAssigned(ctx, id, new Set(), admin);
    expect(calls.map((c) => [c.method, c.body.channel])).toEqual([['chat.postMessage', 'UMEM']]);
    calls = [];
    await notifyAssigned(ctx, id, new Set([member, admin]), admin); // 이미 담당이던 사람은 다시 안 보낸다
    expect(calls).toEqual([]);
  });

  it('sends each linked person a list of what they still have to finish', async () => {
    await createTask(db, admin, { title: '오늘 것', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    await createTask(db, admin, { title: '어제 것', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-22', endDate: null, assigneeIds: [member] });
    const done = await createTask(db, admin, { title: '끝낸 것', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    await setStatus(db, member, done, '2026-12-23', 'done', ctx.now);
    expect(await sendDailyDigest(ctx)).toBe(1); // 관리자는 맡은 게 없어서 안 받는다
    const body = calls[0].body as { channel: string; blocks: { text?: { text: string } }[] };
    expect(body.channel).toBe('UMEM');
    const all = body.blocks.map((b) => b.text?.text ?? '').join('\n');
    expect(all).toContain('오늘 것');
    expect(all).toContain('어제 것');
    expect(all).not.toContain('끝낸 것');
  });

  it('posts today\'s team tasks to the channel in the morning, mentioning linked assignees', async () => {
    expect(await sendMorningPost(ctx, 'CGEN')).toBe(0); // 오늘 할 일이 없으면 안 올린다
    expect(calls).toEqual([]);
    const nobody = await makeUser(db, '연결안함');
    await createTask(db, admin, { title: '온라인 QnA', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member, nobody] });
    await createTask(db, admin, { title: '홍보물', description: null, kind: 'weekly', repeat: 'none', weekdays: [], startDate: '2026-12-21', endDate: null, dueDate: '2026-12-23', assigneeIds: [] });
    await createTask(db, admin, { title: '어제 못 한 것', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-22', endDate: null, assigneeIds: [member] });
    expect(await sendMorningPost(ctx, 'CGEN')).toBe(3);
    const body = calls[0].body as { channel: string; blocks: { text?: { text: string } }[] };
    expect(body.channel).toBe('CGEN');
    const text = body.blocks.map((b) => b.text?.text ?? '').join('\n');
    expect(text).toContain('*온라인 QnA*');
    expect(text).toContain('<@UMEM>, 연결안함');
    expect(text).toContain('*홍보물*   *마감*');
    expect(text).toContain('⏰ *지난 업무*  1');
    expect(text).toContain('*어제 못 한 것*   12/22(화)\n        <@UMEM>');

    // 사이트에서 완료하면 아침 글을 다시 그린다(지난 업무에서 빠진다)
    calls = [];
    const [past] = (await listTaskDefinitions(db)).filter((d) => d.title === '어제 못 한 것');
    await setStatus(db, member, past.id, '2026-12-22', 'done', ctx.now);
    await syncSlackMessage(ctx, past.id);
    const upd = calls.find((c) => c.method === 'chat.update')!;
    expect(upd.body).toMatchObject({ channel: 'CGEN', ts: '111.222' });
    expect(JSON.stringify(upd.body)).not.toContain('어제 못 한 것');
    // 다음 날 체크해도 예전 아침 글은 그날(12/23) 기준으로 다시 그린다
    calls = [];
    ctx.now = at('2026-12-24T01:00:00Z');
    await syncSlackMessage(ctx, past.id);
    const next = calls.find((c) => c.method === 'chat.update')!;
    expect(next.body).toMatchObject({ channel: 'CGEN', ts: '111.222' });
    expect(JSON.stringify(next.body)).toContain('12/23');
  });

  it('puts today\'s onsite lectures (staff + sub-items) at the top of the morning post', async () => {
    await createLecture(db, { title: '강남점', weekday: 2, slot: 'eve', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    await addItem(db, { date: '2026-12-23', slot: 'eve', kind: 'task', text: 'HUMAN 1호 - WEEK ①' }, ctx.now);
    await addItem(db, { date: '2026-12-23', slot: 'eve', kind: 'test', text: '필요필수 1-150' }, ctx.now);
    expect(await sendMorningPost(ctx, 'CGEN')).toBe(1); // 할 일이 없어도 현장 강의가 있으면 올린다
    const text = JSON.stringify(calls[0].body);
    expect(text).toContain('오늘 현장 강의');
    expect(text).toContain('*강남*  |  <@UMEM>');
    expect(text).not.toContain('HUMAN 1호'); // 세부 할 일은 브리핑에 안 넣는다
  });

  it('list buttons in the morning post and evening DM finish that occurrence and redraw the list', async () => {
    const id = await createTask(db, admin, { title: '오늘 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    await sendMorningPost(ctx, 'CGEN');
    type E = { action_id: string; value?: string; text: { text: string } };
    type B = { type: string; text?: { text: string }; elements?: E[] };
    // 버튼은 목록 아래 왼쪽 줄에, 업무 이름과 함께
    const firstButton = (blocks: B[]) => blocks.find((b) => b.type === 'actions' && b.elements?.some((e) => e.value))!.elements!.find((e) => e.value)!;
    const btn = firstButton((calls[0].body as { blocks: B[] }).blocks);
    expect([btn.action_id, btn.value, btn.text.text]).toEqual(['occ_done:0', `mp@2026-12-23|${id}|2026-12-23`, '✓ 오늘 검수']);
    const press = (action_id: string, value: string, user = 'UMEM') =>
      run(onInteraction({ type: 'block_actions', user: { id: user }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id, value }] } as never, ctx));
    await press('occ_done', btn.value!);
    expect((await getOneOffOccurrence(db, id))?.status).toBe('done');
    const redrawn = responses.at(-1)!.body as { replace_original: boolean; blocks: B[] };
    expect(redrawn.replace_original).toBe(true);
    expect(redrawn.blocks.map((b) => b.text?.text ?? '').join('\n')).toContain('✅  ~오늘 검수~');
    expect(firstButton(redrawn.blocks).action_id).toBe('occ_undo:0');
    await press('occ_undo', btn.value!);
    expect((await getOneOffOccurrence(db, id))?.status).toBe('todo');
    // 저녁 DM: 끝내면 목록에서 빠지고, 다 끝내면 축하 문구
    calls = [];
    await sendDailyDigest(ctx);
    const dm = firstButton((calls[0].body as { blocks: B[] }).blocks);
    expect(dm.value).toBe(`d|${id}|2026-12-23`);
    await press('occ_done', dm.value!);
    const after = responses.at(-1)!.body as { blocks: B[] };
    expect(after.blocks[0].text!.text).toContain('남은 업무를 다 끝냈어요');
    // 연결 안 한 사람이 누르면 안내만
    await press('occ_done', dm.value!, 'UNOBODY');
    expect(JSON.stringify(responses.at(-1)!.body)).toContain('연결');
  });

  it('answers fixed phrases in the bot DM and ignores bot messages', async () => {
    const dm = (text: string, extra: Record<string, unknown> = {}) =>
      ({ type: 'event_callback', event: { type: 'message', channel_type: 'im', channel: 'DMEM', user: 'UMEM', text, ...extra } });
    expect(onEvent({ type: 'url_verification', challenge: 'abc' }, ctx).reply).toEqual({ challenge: 'abc' });
    expect(onEvent(dm('내 업무', { bot_id: 'B1' }), ctx).later).toBeUndefined(); // 봇이 보낸 글
    await createTask(db, admin, { title: '오늘 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    const said = async (text: string) => { calls = []; await run(onEvent(dm(text), ctx)); return JSON.stringify(calls[0].body); };
    expect(await said('지금 내가 남은 업무 뭐있어')).toContain('오늘 검수');
    expect(await said('오늘')).toContain('오늘 할 일');
    expect(await said('안녕')).toContain('이렇게 말해 주면');
    // 이름으로 완료: 하나면 바로, 여럿이면 고르기, 없으면 안내
    const id2 = await createTask(db, admin, { title: '오늘 검수 2차', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    expect(await said('검수 완료')).toContain('2개예요');
    expect(await said('2차 끝났어')).toContain('완료했어요');
    expect((await getOneOffOccurrence(db, id2))?.status).toBe('done');
    expect(await said('없는일 완료')).toContain('남은 업무가 없어요');
    expect(calls[0].method).toBe('chat.postMessage');
    expect((calls[0].body as { channel: string }).channel).toBe('DMEM');
  });

  it('fills the create form from what Gemini understood, and says so when Gemini is blocked', async () => {
    ctx.interpret = async () => ({ ok: true, value: { intent: 'create', title: '검수', assignees: ['민지'], kind: 'weekly', date: '2026-12-23', due: '2026-12-25' } });
    await run(onCommand(cmd({ text: '민지한테 금요일까지 검수 맡겨 줘' }), ctx));
    const view = JSON.stringify(calls[0].body.view);
    expect(view).toContain('"initial_value":"검수"');
    expect(view).toContain('2026-12-25');
    expect(view).toContain(String(member));
    calls = []; responses = [];
    ctx.interpret = async () => ({ ok: false, reason: 'blocked' });
    await run(onCommand(cmd({ text: '민지한테 금요일까지 검수 맡겨 줘' }), ctx));
    expect(responses[0].body.text).toContain('무료 한도에 막혀서');
    expect(calls[0].method).toBe('views.open'); // 정해진 말 방식: 쓴 글자 그대로 제목
    ctx.interpret = undefined;
  });

  it('/task 삭제: shows checking at once, admin confirms and the task is gone; members cannot', async () => {
    const id = await createTask(db, admin, { title: '지울 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    await run(onCommand(cmd({ user_id: 'UMEM', text: '검수 삭제해 줘' }), ctx));
    expect(responses.at(-1)!.body).toMatchObject({ replace_original: true });
    expect(responses.at(-1)!.body.text).toContain('관리자만');
    calls = []; responses = [];
    await run(onCommand(cmd({ text: '삭제 지울' }), ctx));
    const view = calls[0].body.view as { callback_id: string; private_metadata: string };
    expect(view.callback_id).toBe('task_delete');
    await run(onInteraction({ type: 'view_submission', user: { id: 'UADMIN' }, view: { callback_id: 'task_delete', private_metadata: view.private_metadata, state: { values: {} } } } as never, ctx));
    expect(await getOneOffOccurrence(db, id)).toBeNull();
  });

  it('posts the question in the channel for everyone and answers in its thread; link codes stay private', async () => {
    threads = true;
    await createTask(db, admin, { title: '오늘 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    const h = onCommand(cmd({ user_id: 'UMEM', text: '내 업무' }), ctx);
    expect(h.reply).toBeNull(); // '나에게만 보이는' 답은 없다
    await run(h);
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage', 'chat.postMessage', 'chat.update']);
    expect(JSON.stringify(calls[0].body)).toContain('확인하는 중');
    expect(calls[1].body).toMatchObject({ channel: 'C1', thread_ts: '111.222' });
    expect(JSON.stringify(calls[1].body)).toContain('오늘 검수');
    expect(JSON.stringify(calls[2].body)).not.toContain('확인하는 중');
    expect(responses).toEqual([]);
    // 등록 창이 열리면 질문 글은 지운다
    calls = [];
    await run(onCommand(cmd({ text: '모의고사 검수' }), ctx));
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage', 'views.open', 'chat.delete']);
    // 연결 코드는 채널에 안 올린다
    calls = [];
    const link = onCommand(cmd({ user_id: 'UNEW', text: '연결 123456' }), ctx);
    expect(link.reply).toMatchObject({ response_type: 'ephemeral' });
    await run(link);
    expect(calls).toEqual([]);
  });

  it('answers more questions: this week, a weekday, a person, overdue, deadlines; start and undo by name', async () => {
    await createTask(db, admin, { title: '목요일 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-24', endDate: null, assigneeIds: [member] });
    await createTask(db, admin, { title: '어제 정리', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-22', endDate: null, assigneeIds: [member] });
    const text = async (t: string, user = 'UMEM') => { responses = []; await run(onCommand(cmd({ user_id: user, text: t }), ctx)); return JSON.stringify(responses.at(-1)!.body); };
    expect(await text('이번 주 할 일')).toContain('목요일 검수');
    expect(await text('목요일 할 일')).toContain('목요일 검수');
    expect(await text('금요일 할 일')).not.toContain('목요일 검수');
    // 사람 + 기간
    expect(await text('민지 이번 주 할 일')).toContain('목요일 검수');
    expect(await text('민지 이번 주 할 일')).toContain('민지 님');
    expect(await text('운영자 이번 주 할 일')).not.toContain('목요일 검수');
    expect(await text('민지 목요일 업무')).toContain('목요일 검수');
    expect(await text('민지 밀린 거')).toContain('어제 정리');
    expect(await text('민지 할 일', 'UADMIN')).toContain('어제 정리');
    expect(await text('밀린 업무')).toContain('어제 정리');
    expect(await text('목요일 검수 시작')).toContain('진행 중');
    expect(await text('목요일 검수 취소')).toContain('되돌렸');
  });

  it('changes onsite attendance after one confirm: swap people, take me out; members only their own', async () => {
    const seung = await makeUser(db, '김승하');
    const lec = await createLecture(db, { title: '강남점', weekday: 3, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    const plan = async (t: string, user: string) => {
      responses = []; await run(onCommand(cmd({ user_id: user, text: t }), ctx));
      return responses.at(-1)!.body as { text: string; blocks?: { elements?: { action_id: string; value: string }[] }[] };
    };
    const press = async (user: string, value: string) => {
      responses = [];
      await run(onInteraction({ type: 'block_actions', user: { id: user }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'onsite_apply', value }] } as never, ctx));
      return JSON.stringify(responses.at(-1)!.body);
    };
    const staff = async () => (await getOnsiteDays(db, '2026-12-24', '2026-12-24'))[0].lectures[0].staff.map((p) => p.name);
    // 출근 = 현장 강의 출근
    expect((await plan('내 출근 언제야', 'UMEM')).text).toContain('민지 님 다음 출근');
    expect(JSON.stringify(await plan('이번 주 출근', 'UMEM'))).toContain('`오후` 강남 | 민지');
    expect(JSON.stringify(await plan('김승하 출근', 'UMEM'))).toContain('출근하는 현장 강의가 없어요');
    // 관리자: 목요일 강남 민지 대신 승하
    const swap = await plan('목요일 강남 민지 대신 승하', 'UADMIN');
    expect(JSON.stringify(swap)).toContain('이렇게 바꿀까요');
    expect(await staff()).toEqual(['민지']); // 누르기 전에는 그대로
    const apply = swap.blocks!.flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'onsite_apply')!;
    expect(await press('UADMIN', apply.value)).toContain('바꿨어요');
    expect(await staff()).toEqual(['김승하']);
    // 멤버가 남의 출근을 바꾸려 하면 막힘
    expect((await plan('목요일 강남 김승하 빼 줘', 'UMEM')).text).toContain('관리자만');
    // 다음 주를 넘어 날짜로 말해도(1/7은 2주 뒤 목요일)
    expect(JSON.stringify(await plan('1/7일 출근에서 민지 빼줘', 'UADMIN'))).toContain('1/7(목)');
    // 멤버: 이번 주 출근 나 빼 줘 (원래대로 되돌린 뒤)
    await press('UADMIN', JSON.stringify([{ l: lec, d: '2026-12-24', u: seung, k: null, w: 0 }, { l: lec, d: '2026-12-24', u: member, k: null, w: 1 }]));
    const out = await plan('이번 주 출근 나 빼 줘', 'UMEM');
    const v = out.blocks!.flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'onsite_apply')!;
    await press('UMEM', v.value);
    expect(await staff()).toEqual([]);
  });

  it('links an account from a pasted plain-text "@taskbot 연결 123456" (not a real mention)', async () => {
    const newbie = await makeUser(db, '새사람');
    const { code } = await createLinkCode(db, newbie, ctx.now);
    await run(onEvent({ type: 'event_callback', event: { type: 'message', channel_type: 'channel', channel: 'C1', user: 'UNEW', text: `@taskbot 연결 ${code}`, ts: '7.1' } }, ctx));
    const [row] = await db.select({ s: users.slackUserId }).from(users).where(eq(users.id, newbie));
    expect(row.s).toBe('UNEW');
    // 진짜 멘션이 섞인 글은 app_mention 쪽이 맡으니 여기서는 그냥 둔다
    calls = []; responses = [];
    await run(onEvent({ type: 'event_callback', event: { type: 'message', channel_type: 'channel', channel: 'C1', user: 'UMEM', text: '<@UBOT> 내 업무', ts: '7.2' } }, ctx));
    expect(calls).toEqual([]);
  });

  it('answers @Team Task mentions in the thread like /task (no modal there: create gives a button)', async () => {
    await createTask(db, admin, { title: '오늘 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    const mention = (text: string) => run(onEvent({ type: 'event_callback', event: { type: 'app_mention', channel: 'C1', user: 'UMEM', text: `<@UBOT> ${text}`, ts: '9.1', thread_ts: '5.5' } }, ctx));
    await mention('내 업무');
    expect(calls.at(-1)).toMatchObject({ method: 'chat.postMessage', body: { channel: 'C1', thread_ts: '5.5' } });
    expect(JSON.stringify(calls.at(-1)!.body)).toContain('오늘 검수');
    calls = [];
    await mention('모의고사 검수');
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage']);
    expect(JSON.stringify(calls[0].body)).toContain('open_create');
    // 목록 답 안의 `/task …` 안내도 멘션 형태로
    calls = [];
    await run(onEvent({ type: 'event_callback', event: { type: 'app_mention', channel: 'C1', user: 'UMEM', text: '<@UBOT> 민지 출근', ts: '9.4' } }, ctx));
    expect(JSON.stringify(calls.find((c) => c.method === 'chat.postMessage')!.body)).not.toContain('/task');
    // 멘션으로 연결: 답은 그 사람에게만(postEphemeral)
    calls = [];
    await run(onEvent({ type: 'event_callback', event: { type: 'app_mention', channel: 'C1', user: 'UNEW', text: '<@UBOT> 연결 000000', ts: '9.1' } }, ctx));
    expect(calls.map((c) => c.method)).toEqual(['chat.postEphemeral']);
    // 채널에 바로 쓴 글이면 채널에(댓글 없는 글의 스레드에는 안 보이니까), 스레드 안이면 그 스레드에
    expect(calls[0].body).toMatchObject({ user: 'UNEW' });
    expect(calls[0].body.thread_ts).toBeUndefined();
    calls = [];
    await run(onEvent({ type: 'event_callback', event: { type: 'app_mention', channel: 'C1', user: 'UNEW', text: '<@UBOT> 연결 000000', ts: '9.5', thread_ts: '5.5' } }, ctx));
    expect(calls[0].body).toMatchObject({ user: 'UNEW', thread_ts: '5.5' });
    // 멘션 목록의 '앱' 쪽(<@B…>)으로 불러도: 채널 글로 받아서 답한다
    calls = [];
    ctx.slack = fake({ 'auth.test': { user_id: 'UBOT', bot_id: 'BBOT' } });
    await run(onEvent({ type: 'event_callback', event: { type: 'message', channel_type: 'group', channel: 'C1', user: 'UMEM', text: '<@BBOT> 내 업무', ts: '9.2' } }, ctx));
    expect(calls.find((c) => c.method === 'chat.postMessage')!.body).toMatchObject({ thread_ts: '9.2' });
    // 봇 사용자로 부른 글은 app_mention 이 맡으니 여기선 무시(두 번 답하지 않게)
    calls = [];
    await run(onEvent({ type: 'event_callback', event: { type: 'message', channel_type: 'group', channel: 'C1', user: 'UMEM', text: '<@UBOT> <@BBOT> 내 업무', ts: '9.3' } }, ctx));
    expect(calls.filter((c) => c.method === 'chat.postMessage')).toEqual([]);
    ctx.slack = fake();
    // 수정도 멘션으로: 버튼 → 누르면 창
    calls = [];
    await mention('수정 오늘');
    const btn = (calls[0].body.blocks as { elements?: { action_id: string; value: string }[] }[]).flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'open_view')!;
    calls = [];
    await run(onInteraction({ type: 'block_actions', user: { id: 'UADMIN' }, trigger_id: 'T9', response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'open_view', value: btn.value }] } as never, ctx));
    expect(calls[0]).toMatchObject({ method: 'views.open', body: { trigger_id: 'T9' } });
  });

  it('changes task assignees after one confirm: "1/2 업무에서 민지 빼 줘", swap, members send a request', async () => {
    const seung = await makeUser(db, '김승하');
    const id = await createTask(db, admin, { title: '연초 정리', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2027-01-02', endDate: null, assigneeIds: [member, seung] });
    const plan = async (t: string, user: string) => {
      responses = []; await run(onCommand(cmd({ user_id: user, text: t }), ctx));
      return responses.at(-1)!.body as { text: string; blocks?: { elements?: { action_id: string; value: string }[] }[] };
    };
    const valueOf = (m: { blocks?: { elements?: { action_id: string; value: string }[] }[] }) => m.blocks!.flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'assign_apply')!.value;
    const press = (user: string, value: string) => run(onInteraction({ type: 'block_actions', user: { id: user }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'assign_apply', value }] } as never, ctx));
    const owners = async () => (await listTaskDefinitions(db)).find((d) => d.id === id)!.assigneeIds.sort();
    const m = await plan('1/2일 업무에서 민지 빼줘', 'UADMIN');
    expect(JSON.stringify(m)).toContain('민지 빠짐');
    await press('UADMIN', valueOf(m));
    expect(await owners()).toEqual([seung]);
    await press('UADMIN', valueOf(await plan('연초 정리 담당 승하 대신 민지', 'UADMIN')));
    expect(await owners()).toEqual([member]);
    // 멤버는 요청으로
    await press('UMEM', valueOf(await plan('1/2 업무에 승하 추가', 'UMEM')));
    expect(await owners()).toEqual([member]);
    expect((await listPendingRequests(db)).length).toBe(1);
  });

  it('answers questions about one task and moves or hands it off after a confirm', async () => {
    const id = await createTask(db, admin, { title: '모의고사 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-24', endDate: null, assigneeIds: [member] });
    const say = async (t: string, user = 'UADMIN') => { responses = []; await run(onCommand(cmd({ user_id: user, text: t }), ctx)); return responses.at(-1)!.body as { text: string; blocks?: { elements?: { action_id: string; value: string }[] }[] }; };
    const valueOf = (m: { blocks?: { elements?: { action_id: string; value: string }[] }[] }, a: string) => m.blocks!.flatMap((b) => b.elements ?? []).find((e) => e.action_id === a)!.value;
    const press = (a: string, value: string, user = 'UADMIN') => run(onInteraction({ type: 'block_actions', user: { id: user }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: a, value }] } as never, ctx));
    const def = async () => (await listTaskDefinitions(db)).find((d) => d.id === id)!;
    await db.update(tasks).set({ slackChannel: 'C1', slackTs: '111.222' }).where(eq(tasks.id, id)); // 슬랙에서 만든 업무처럼
    const threadReplies = () => calls.filter((c) => c.method === 'chat.postMessage' && c.body.thread_ts === '111.222').map((c) => String(c.body.text));
    const info = JSON.stringify(await say('검수 누가 해?'));
    expect(info).toContain('모의고사 검수');
    expect(info).toContain('민지');
    // 날짜 옮기기
    const mv = await say('검수 금요일로 미뤄줘');
    expect(JSON.stringify(mv)).toContain('12/25(금)');
    await press('move_apply', valueOf(mv, 'move_apply'));
    expect((await def()).startDate).toBe('2026-12-25');
    // 채널 메시지는 고치되, 스레드에 바뀐 점 답글은 안 단다
    expect(calls.some((c) => c.method === 'chat.update' && c.body.ts === '111.222')).toBe(true);
    expect(threadReplies()).toEqual([]);
    // 넘기기: 민지 → 운영자
    const ho = await say('검수 운영자한테 넘겨줘');
    expect(JSON.stringify(ho)).toContain('민지 → 운영자');
    await press('assign_apply', valueOf(ho, 'assign_apply'));
    expect((await def()).assigneeIds).toEqual([admin]);
    expect(threadReplies()).toEqual([]);
    // 없는 업무 이름이면 묻기 답에서 못 찾았다고
    expect(JSON.stringify(await say('회계 누가 해?'))).toContain('못 찾았어요');
  });

  it('adds me to every branch but one over a date range ("최러기" = 최상위권 러셀 기숙)', async () => {
    await createLecture(db, { title: '최상위권 러셀 기숙', weekday: 3, slot: 'eve', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    await createLecture(db, { title: '대치점', weekday: 5, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    await createLecture(db, { title: '러셀 대치(고3)+', weekday: 4, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now); // 괄호·기호가 있는 이름도
    responses = [];
    await run(onCommand(cmd({ user_id: 'UADMIN', text: '12/31-1/15일의 최러기를 뺀 모든 지점의 출근에 나를 넣어줘' }), ctx));
    const m = responses.at(-1)!.body as { blocks: { elements?: { action_id: string; value: string }[] }[] };
    const shown = JSON.stringify(m);
    expect(shown).toContain('대치점');
    expect(shown).toContain('최상위권 러셀 기숙 제외');
    expect(shown).not.toContain('*최상위권 러셀 기숙*');
    const v = m.blocks.flatMap((b) => b.elements ?? []).find((e) => e.action_id === 'onsite_apply')!.value;
    await run(onInteraction({ type: 'block_actions', user: { id: 'UADMIN' }, response_url: 'https://hooks.slack.com/a', actions: [{ action_id: 'onsite_apply', value: v }] } as never, ctx));
    const days = await getOnsiteDays(db, '2026-12-31', '2027-01-15');
    const all = days.flatMap((d) => d.lectures.map((l) => ({ t: l.title, me: l.staff.some((p) => p.name === '운영자') })));
    expect(all.filter((x) => x.t !== '최상위권 러셀 기숙').every((x) => x.me)).toBe(true);
    expect(all.filter((x) => x.t === '최상위권 러셀 기숙').some((x) => x.me)).toBe(false);
  });

  it('"이번 주 남은 할 일 전체" shows only unfinished team tasks', async () => {
    const a = await createTask(db, admin, { title: '끝낸 검수', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-23', endDate: null, assigneeIds: [member] });
    await createTask(db, admin, { title: '남은 회의', description: null, kind: 'dated', repeat: 'none', weekdays: [], startDate: '2026-12-25', endDate: null, assigneeIds: [admin] });
    await setStatus(db, member, a, '2026-12-23', 'done', ctx.now);
    responses = [];
    await run(onCommand(cmd({ user_id: 'UMEM', text: '이번주 남은 할일 나를 포함한 전체 기준' }), ctx));
    const shown = JSON.stringify(responses.at(-1)!.body);
    expect(shown).toContain('남은 회의');
    expect(shown).not.toContain('끝낸 검수');
    expect(shown).toContain('남은 할 일 1개');
  });

  it('shows attendance over a range: "12/31-1월 한달간 출근 일정 알려줘"', async () => {
    await createLecture(db, { title: '강남점', weekday: 3, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    responses = [];
    await run(onCommand(cmd({ user_id: 'UMEM', text: '12/31-1월 한달간 출근 일정 알려줘' }), ctx));
    const shown = JSON.stringify(responses.at(-1)!.body);
    expect(shown).toContain('12/31(목) ~ 1/31(일)');
    expect(shown).toContain('12/31(목)');
    expect(shown).toContain('1/28(목)');
    responses = [];
    await run(onCommand(cmd({ user_id: 'UMEM', text: '1월 내 출근' }), ctx));
    const mine = JSON.stringify(responses.at(-1)!.body);
    expect(mine).toContain('민지 님 출근');
    expect(mine).toContain('4번'); // 1월 목요일 강남점: 1/7 14 21 28
  });

  it('on Thursday morning DMs this Thu~Wed onsite staff to every linked member; other days nothing', async () => {
    const lec = await createLecture(db, { title: '강남점', weekday: 3, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    const lec2 = await createLecture(db, { title: '대치점', weekday: 4, slot: 'eve', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    await setChange(db, admin, { lectureId: lec, date: '2026-12-24', userId: admin, kind: 'on' }, ctx.now); // 추가
    await setChange(db, admin, { lectureId: lec2, date: '2026-12-25', userId: member, kind: 'off', note: '병원' }, ctx.now); // 빠짐(사유)
    // 목요일이 아니면 안 올린다 (ctx.now 는 12/23(수))
    expect(await sendWeeklyOnsite(ctx)).toBe(0);
    expect(calls).toEqual([]);
    ctx.now = at('2026-12-24T00:00:00Z'); // 12/24(목) 9시
    expect(await sendWeeklyOnsite(ctx)).toBe(2);
    const body = JSON.stringify(calls[0].body);
    expect(body).toContain('12/24(목) ~ 12/30(수)');
    // 채널에는 안 올리고, 슬랙을 연결한 팀원 모두에게 DM으로만
    expect(calls.map((c) => c.body.channel).sort()).toEqual(['UADMIN', 'UMEM']);
    expect(body).not.toContain('강남점');
    expect(body).toContain('민지');
    expect(body).toContain('현장 강의 없음');
    expect(body).not.toMatch(/\d+번/);
    expect(body).toContain('`오후` 강남 | 민지, *운영자*');
    expect(body).toContain('🚩 출근 변경사항');
    const detail = body;
    expect(detail).toContain('12/24(목) `오후` 강남: *운영자* 추가');
    expect(detail).toContain('12/25(금) `저녁` 대치: 민지(병원) 빠짐');
    // 교체: 사유는 빠진 사람에게만, 'Slack' 표시는 사유로 안 보인다
    const lec3 = await createLecture(db, { title: '분당', weekday: 5, slot: 'pm', startDate: '2026-12-01', endDate: '2027-02-28', staffIds: [member] }, ctx.now);
    await setChange(db, admin, { lectureId: lec3, date: '2026-12-26', userId: member, kind: 'off', note: '학교 일정' }, ctx.now);
    await setChange(db, admin, { lectureId: lec3, date: '2026-12-26', userId: admin, kind: 'on', note: '학교 일정' }, ctx.now);
    await setChange(db, admin, { lectureId: lec2, date: '2026-12-25', userId: admin, kind: 'on', note: 'Slack' }, ctx.now);
    calls = [];
    expect(await sendWeeklyOnsite(ctx)).toBe(2);
    const b2 = JSON.stringify(calls[0].body);
    expect(b2).toContain('12/26(토) `오후` 분당: 민지(학교 일정) → *운영자*');
    expect(b2).not.toContain('Slack');
    expect(body).not.toContain('@taskbot');
    // @taskbot 출근 정리: 같은 모양, 물어볼 때는 월~일 한 주
    calls = []; responses = [];
    ctx.now = at('2026-12-29T01:00:00Z'); // 12/29(화)
    await run(onCommand(cmd({ user_id: 'UMEM', text: '출근 정리' }), ctx));
    expect(JSON.stringify(responses.at(-1)?.body ?? calls.at(-1)?.body)).toContain('12/28(월) ~ 1/3(일)');
  });
});
