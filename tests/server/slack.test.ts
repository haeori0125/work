import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { tasks } from '@/db/schema';
import type { Db } from '@/db/types';
import { listPendingRequests } from '@/lib/requests';
import { createLinkCode } from '@/lib/slack-link';
import { getOneOffOccurrence, setStatus } from '@/lib/tasks';
import { onCommand, onInteraction, syncSlackMessage, type SlackClient, type SlackCtx } from '@/server/slack';
import { createTestDb } from '../helpers/db';
import { at, makeUser } from '../helpers/fixtures';

type Call = { method: string; body: Record<string, unknown> };
let db: Db; let admin: number; let member: number;
let calls: Call[]; let responses: { url: string; body: Record<string, unknown> }[];
let ctx: SlackCtx;

const fake = (overrides: Record<string, Record<string, unknown>> = {}): SlackClient => ({
  call: async (method, body) => { calls.push({ method, body }); return { ok: true, channel: body.channel, ts: '111.222', ...(overrides[method] ?? {}) } as never; },
  respond: async (url, body) => { responses.push({ url, body }); },
});
const run = async (h: { reply: unknown; later?: () => Promise<void> }) => { await h.later?.(); return h.reply; };
const cmd = (o: Record<string, string>) => new URLSearchParams({ user_id: 'UADMIN', channel_id: 'C1', trigger_id: 'T1', response_url: 'https://hooks.slack.com/x', text: '', ...o });
const state = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { v }]));
const submit = (user: string, values: Record<string, unknown>, meta = { channel: 'C1', asRequest: false }) => ({
  type: 'view_submission', user: { id: user }, view: { callback_id: 'task_create', private_metadata: JSON.stringify(meta), state: { values: state(values) } },
});

beforeEach(async () => {
  db = await createTestDb();
  admin = await makeUser(db, '운영자', { role: 'admin' });
  member = await makeUser(db, '민지');
  calls = []; responses = [];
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

  it('opens the modal; admin creates a task, posts it to the channel and remembers where', async () => {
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
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage']);
    expect(calls[0].body.channel).toBe('C1');
    const [t] = await db.select().from(tasks);
    expect([t.title, t.startDate, t.slackChannel, t.slackTs]).toEqual(['모의고사 검수', '2026-12-24', 'C1', '111.222']);
    expect((await getOneOffOccurrence(db, t.id))?.assignees.map((a) => a.name)).toEqual(['민지']);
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
    expect(calls[0].method).toBe('chat.postEphemeral');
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
    const posted = calls[0].body as { blocks: { type: string; text?: { text: string }; elements?: { action_id: string }[] }[] };
    expect(posted.blocks[1].text!.text).toContain('교육청 · 민지');
    expect(posted.blocks.at(-1)!.elements!.map((e) => e.action_id)).toEqual(['task_open']);
  });

  it('falls back to a DM when the bot is not in the channel', async () => {
    ctx.slack = fake({ 'chat.postMessage': { ok: false, error: 'not_in_channel' } });
    await run(onInteraction(submit('UADMIN', { title: { value: '검수' }, kind: { selected_option: { value: 'dated' } }, date: { selected_date: '2026-12-23' } }) as never, ctx));
    expect(calls.map((c) => c.body.channel)).toEqual(['C1', 'UADMIN']);
    expect(await db.select({ ts: tasks.slackTs }).from(tasks).where(eq(tasks.title, '검수'))).toEqual([{ ts: null }]);
  });
});
