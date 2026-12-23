// 슬랙에서 온 요청 처리: /task 명령어, 등록 창 제출, 메시지의 완료 버튼.
// 슬랙은 3초 안에 답을 받아야 해서, 바로 답할 것(reply)과 답한 뒤 할 일(later)을 나눠 돌려준다.
import { and, eq, isNull } from 'drizzle-orm';
import { tasks, users } from '@/db/schema';
import type { Db } from '@/db/types';
import { AppError } from '@/lib/errors';
import { listActiveMembers } from '@/lib/members';
import { createRequest } from '@/lib/requests';
import {
  HELP_TEXT, MAX_PARTS, buildTaskMessage, buildTaskModal, parseCommand, readTaskModal, whenLabel, type ModalMeta,
} from '@/lib/slack';
import { findUserBySlack, redeemLinkCode, unlinkSlack } from '@/lib/slack-link';
import { createTask, getOneOffOccurrence, setStatus, type Occurrence } from '@/lib/tasks';
import { formatKstTime, kstDate, weekStartOf } from '@/lib/time';

type Json = Record<string, unknown>;
export type SlackClient = {
  /** 슬랙 웹 API(chat.postMessage 등). ok:false도 그대로 돌려준다 */
  call: (method: string, body: Json) => Promise<Json & { ok: boolean; error?: string }>;
  /** 명령어·버튼이 준 response_url로 답장 */
  respond: (url: string, body: Json) => Promise<void>;
};
export type SlackCtx = { db: Db; slack: SlackClient; now: Date; siteUrl: string };
export type Handled = { reply: Json | null; later?: () => Promise<void> };

const ephemeral = (text: string) => ({ response_type: 'ephemeral', text });
const NOT_LINKED = '먼저 Team Task 계정과 연결해 주세요. Team Task → 설정 → *슬랙 연결*에서 코드를 받아 `/task 연결 123456` 처럼 입력하면 돼요.';

function errText(e: unknown): string {
  if (e instanceof AppError) { console.warn('[slack]', e.code, e.message); return e.message; }
  console.error('[slack]', e);
  return '처리하지 못했어요. 잠시 뒤 다시 해 주세요.';
}

// ── /task 명령어 ──────────────────────────────────────────
export function onCommand(form: URLSearchParams, ctx: SlackCtx): Handled {
  const slackUser = form.get('user_id') ?? '';
  const responseUrl = form.get('response_url') ?? '';
  const cmd = parseCommand(form.get('text') ?? '');
  const say = (text: string) => ctx.slack.respond(responseUrl, ephemeral(text));
  if (cmd.kind === 'help') return { reply: ephemeral(HELP_TEXT) };
  if (cmd.kind === 'link') {
    return {
      reply: null,
      later: async () => {
        try {
          const { name } = await redeemLinkCode(ctx.db, cmd.code, slackUser, ctx.now);
          await say(`✅ Team Task *${name}* 님 계정과 연결됐어요. 이제 \`/task 할 일\` 로 업무를 등록할 수 있어요.`);
        } catch (e) { await say(errText(e)); }
      },
    };
  }
  if (cmd.kind === 'unlink') {
    return {
      reply: null,
      later: async () => { await say((await unlinkSlack(ctx.db, { slackUserId: slackUser })) ? '연결을 끊었어요.' : '연결된 계정이 없어요.'); },
    };
  }
  // 업무 등록 창 열기(창은 명령어를 받은 뒤 3초 안에 열어야 한다)
  return {
    reply: null,
    later: async () => {
      try {
        const user = await findUserBySlack(ctx.db, slackUser);
        if (!user) { await say(NOT_LINKED); return; }
        const members = await listActiveMembers(ctx.db);
        const meta: ModalMeta = { channel: form.get('channel_id') ?? '', asRequest: user.role !== 'admin' };
        const view = buildTaskModal({ title: cmd.title, today: kstDate(ctx.now), members, me: user.id, meta });
        const res = await ctx.slack.call('views.open', { trigger_id: form.get('trigger_id'), view });
        if (!res.ok) await say(res.error === 'expired_trigger_id' ? '창을 여는 데 시간이 걸렸어요. `/task` 를 한 번 더 입력해 주세요.' : `창을 열지 못했어요 (${res.error}).`);
      } catch (e) { await say(errText(e)); }
    },
  };
}

// ── 등록 창 제출 · 버튼 ───────────────────────────────────
type Payload = {
  type: string;
  user: { id: string };
  view?: { id?: string; hash?: string; callback_id: string; private_metadata: string; state: { values: Parameters<typeof readTaskModal>[0] } };
  actions?: { action_id: string; value?: string }[];
  response_url?: string;
  channel?: { id: string };
  container?: { channel_id?: string; message_ts?: string };
};

export function onInteraction(p: Payload, ctx: SlackCtx): Handled {
  if (p.type === 'view_submission' && p.view?.callback_id === 'task_create') {
    const read = readTaskModal(p.view.state.values);
    if ('errors' in read) return { reply: { response_action: 'errors', errors: read.errors } };
    const meta = JSON.parse(p.view.private_metadata || '{}') as ModalMeta;
    return { reply: null, later: () => submitTask(p.user.id, meta.channel, read.input, ctx) };
  }
  if (p.type === 'block_actions' && p.view?.callback_id === 'task_create') {
    // 등록 창의 '+ 파트 추가' / '− 마지막 파트 빼기': 줄 수를 바꿔 창을 다시 그린다(적어 둔 내용은 슬랙이 지켜 준다)
    const id = p.actions?.[0]?.action_id;
    if (id === 'add_part' || id === 'remove_part') {
      const view = p.view;
      return {
        reply: null,
        later: async () => {
          const meta = JSON.parse(view.private_metadata || '{}') as ModalMeta;
          const parts = Math.max(0, Math.min(MAX_PARTS, (meta.parts ?? 0) + (id === 'add_part' ? 1 : -1)));
          const user = await findUserBySlack(ctx.db, p.user.id);
          const members = await listActiveMembers(ctx.db);
          const title = view.state.values.title?.v?.value ?? '';
          const next = buildTaskModal({ title, today: kstDate(ctx.now), members, me: user?.id ?? null, meta: { ...meta, parts } });
          await ctx.slack.call('views.update', { view_id: view.id, hash: view.hash, view: next });
        },
      };
    }
    return { reply: null };
  }
  if (p.type === 'block_actions') {
    const act = p.actions?.[0];
    if (act && (act.action_id === 'task_done' || act.action_id === 'task_undo')) {
      return { reply: null, later: () => toggleDone(p, Number(act.value), act.action_id === 'task_done', ctx) };
    }
  }
  return { reply: null };
}

/** 사용자에게만 보이는 알림: 채널에 못 보내면 개인 메시지로 */
async function tellUser(ctx: SlackCtx, channel: string, slackUser: string, text: string) {
  const r = channel ? await ctx.slack.call('chat.postEphemeral', { channel, user: slackUser, text }) : { ok: false };
  if (!r.ok) await ctx.slack.call('chat.postMessage', { channel: slackUser, text });
}

async function submitTask(slackUser: string, channel: string, input: Parameters<typeof createTask>[2], ctx: SlackCtx) {
  try {
    const user = await findUserBySlack(ctx.db, slackUser);
    if (!user) { await tellUser(ctx, channel, slackUser, NOT_LINKED); return; }
    if (user.role !== 'admin') {
      // 멤버는 사이트와 같게 관리자 승인 요청으로
      await createRequest(ctx.db, user.id, input, ctx.now);
      await tellUser(ctx, channel, slackUser, `📝 *${input.title}* 업무 요청을 보냈어요. 관리자가 승인하면 업무에 추가돼요.`);
      return;
    }
    const taskId = await createTask(ctx.db, user.id, input);
    const occ = await getOneOffOccurrence(ctx.db, taskId);
    const msg = buildTaskMessage({
      taskId, title: input.title, when: whenLabel(input), assignees: occ?.assignees.map((a) => a.name) ?? [],
      createdBy: user.name, siteUrl: ctx.siteUrl, hasParts: !!occ?.parts.length, parts: partsOf(occ),
    });
    // 채널에 올리고, 나중에 완료되면 고칠 수 있게 위치를 남긴다
    let posted = channel ? await ctx.slack.call('chat.postMessage', { channel, ...msg }) : { ok: false, error: 'no_channel' };
    if (!posted.ok) {
      posted = await ctx.slack.call('chat.postMessage', { channel: slackUser, ...msg });
      if (posted.ok && channel) await ctx.slack.call('chat.postMessage', { channel: slackUser, text: '채널에 올리지 못해서 여기로 보냈어요. 비공개 채널이면 `/invite @Team Task` 로 봇을 초대해 주세요.' });
    }
    if (posted.ok && typeof posted.channel === 'string' && typeof posted.ts === 'string') {
      await ctx.db.update(tasks).set({ slackChannel: posted.channel, slackTs: posted.ts }).where(eq(tasks.id, taskId));
    }
  } catch (e) { await tellUser(ctx, channel, slackUser, errText(e)); }
}

const partsOf = (o: Occurrence | null) => o?.parts.map((x) => ({ title: x.title, assignee: x.assignee?.name ?? null, done: x.status === 'done' })) ?? [];

const keyOf = (o: Pick<Occurrence, 'kind' | 'startDate'>) => (o.kind === 'dated' ? o.startDate : weekStartOf(o.startDate));

async function toggleDone(p: Payload, taskId: number, done: boolean, ctx: SlackCtx) {
  const say = (text: string) => (p.response_url ? ctx.slack.respond(p.response_url, { ...ephemeral(text), replace_original: false }) : Promise.resolve());
  try {
    const user = await findUserBySlack(ctx.db, p.user.id);
    if (!user) { await say(NOT_LINKED); return; }
    const occ = await getOneOffOccurrence(ctx.db, taskId);
    if (!occ) { await say('이 업무는 지워졌거나 찾을 수 없어요.'); return; }
    if (occ.parts.length) { await say('파트가 있는 업무는 Team Task에서 파트마다 체크해 주세요.'); return; }
    await setStatus(ctx.db, user.id, taskId, keyOf(occ), done ? 'done' : 'todo', ctx.now);
    const msg = await taskMessage(ctx, taskId);
    if (msg && p.response_url) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
  } catch (e) { await say(errText(e)); }
}

/** 지금 상태로 메시지 다시 그리기 */
async function taskMessage(ctx: SlackCtx, taskId: number) {
  const occ = await getOneOffOccurrence(ctx.db, taskId);
  if (!occ) return null;
  const [row] = await ctx.db.select({ by: users.name }).from(tasks).innerJoin(users, eq(users.id, tasks.createdBy)).where(eq(tasks.id, taskId));
  const ch = occ.lastChange;
  return buildTaskMessage({
    taskId, title: occ.title, when: whenLabel(occ), assignees: occ.assignees.map((a) => a.name), createdBy: row?.by ?? '',
    siteUrl: ctx.siteUrl, hasParts: occ.parts.length > 0, parts: partsOf(occ),
    done: occ.status === 'done' && ch ? { by: ch.userName, at: `${Number(kstDate(ch.at).slice(5, 7))}/${Number(kstDate(ch.at).slice(8))} ${formatKstTime(ch.at)}` } : null,
  });
}

/** Team Task에서 상태가 바뀌면 슬랙 메시지도 맞춘다(슬랙에서 만든 업무만) */
export async function syncSlackMessage(ctx: SlackCtx, taskId: number): Promise<void> {
  const [t] = await ctx.db.select({ ch: tasks.slackChannel, ts: tasks.slackTs }).from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!t?.ch || !t.ts) return;
  const msg = await taskMessage(ctx, taskId);
  if (msg) await ctx.slack.call('chat.update', { channel: t.ch, ts: t.ts, ...msg });
}

// ── 진짜 슬랙 ─────────────────────────────────────────────
export function slackFromEnv(): SlackClient | null {
  const token = process.env.SLACK_BOT_TOKEN?.trim();
  if (!token) return null;
  return {
    call: async (method, body) => {
      const res = await fetch(`https://slack.com/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      });
      return res.json();
    },
    respond: async (url, body) => {
      // response_url은 슬랙 주소일 때만(엉뚱한 곳으로 보내지 않게)
      if (!/^https:\/\/hooks\.slack\.com\//.test(url)) return;
      await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    },
  };
}

export function siteUrlOf(req: Request): string {
  return process.env.SITE_URL || new URL(req.url).origin;
}
