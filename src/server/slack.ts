import type { TaskDefinition } from '@/lib/tasks';
// 슬랙에서 온 요청 처리: /taskbot 명령어, 등록 창 제출, 메시지의 완료 버튼.
// 슬랙은 3초 안에 답을 받아야 해서, 바로 답할 것(reply)과 답한 뒤 할 일(later)을 나눠 돌려준다.
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { taskAssignees, taskParts, tasks, users } from '@/db/schema';
import type { Db } from '@/db/types';
import { AppError } from '@/lib/errors';
import { listActiveMembers } from '@/lib/members';
import type { AiIntent, Interpreter } from '@/lib/gemini';
import { createRequest } from '@/lib/requests';
import {
  DM_HELP_TEXT, looksLikeQuestion, readCreateWords, HELP_TEXT, MAX_PARTS, type ModalInitial, buildAssignedDM, buildDeleteConfirm, buildDigest, buildMorningPost, buildTaskList, type ListItem, buildPickModal, buildPartsMessage, type PartLine, buildTaskMessage, buildTaskModal, parseCommand, readTaskModal, whenLabel, type ModalMeta,
} from '@/lib/slack';
import { findUserBySlack, redeemLinkCode, unlinkSlack } from '@/lib/slack-link';
import { MORE_KINDS, answerMore, applyAssign, applyMove, applyOnsite, redrawMore } from './slack-more';
import {
  createTask, deleteTask, getDayOccurrences, getWeekGoals, setPartStatus, getOneOffOccurrence, getPastOccurrences, getTodayOccurrences, isMineToFinish, listTaskDefinitions, setStatus, updateTask, type Occurrence,
} from '@/lib/tasks';
import { addDays, formatDateLabel, formatKstTime, kstDate, weekStartOf } from '@/lib/time';

type Json = Record<string, unknown>;
export type SlackClient = {
  /** 슬랙 웹 API(chat.postMessage 등). ok:false도 그대로 돌려준다 */
  call: (method: string, body: Json) => Promise<Json & { ok: boolean; error?: string }>;
  /** 명령어·버튼이 준 response_url로 답장 */
  respond: (url: string, body: Json) => Promise<void>;
};
/** /taskbot 답을 어디로 보낼지: 채널에 질문을 올리고 그 스레드에 답(모두에게 보임), 안 되면 나에게만 */
export type Out = { start(): Promise<void>; send(msg: Record<string, unknown>): Promise<void>; opened(): Promise<void> };
export type SlackCtx = { db: Db; slack: SlackClient; now: Date; siteUrl: string; interpret?: Interpreter | null; responseUrl?: string; out?: Out };
export type Handled = { reply: Json | null; later?: () => Promise<void> };

const ephemeral = (text: string) => ({ response_type: 'ephemeral', text });
const NOT_LINKED = '먼저 Team Task 계정과 연결해 주세요. Team Task → 설정 → *슬랙 연결*에서 코드를 받아 `/taskbot 연결 123456` 처럼 입력하면 돼요. (`@taskbot 연결 123456` 도 돼요)';

function errText(e: unknown): string {
  if (e instanceof AppError) { console.warn('[slack]', e.code, e.message); return e.message; }
  console.error('[slack]', e);
  return '처리하지 못했어요. 잠시 뒤 다시 해 주세요.';
}

// ── /taskbot 명령어 ──────────────────────────────────────────
export function onCommand(form: URLSearchParams, ctx: SlackCtx): Handled {
  ctx.responseUrl = form.get('response_url') ?? '';
  const cmd = parseCommand(form.get('text') ?? '');
  // 연결 코드는 남이 보면 안 되니 나에게만. 나머지는 채널에 질문을 올리고 스레드에 답한다
  const secret = cmd.kind === 'link' || cmd.kind === 'unlink';
  ctx.out = secret ? privateOut(ctx) : threadOut(ctx, form, cmd.kind === 'create' && !!ctx.interpret);
  const handled = commandInner(form, cmd, ctx);
  if (handled.later) {
    const inner = handled.later;
    handled.later = async () => { await ctx.out!.start(); await inner(); };
    if (secret && !handled.reply) handled.reply = ephemeral('⏳ 확인하는 중이에요…');
  }
  return handled;
}

const plain = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function privateOut(ctx: SlackCtx): Out {
  const url = ctx.responseUrl ?? '';
  return {
    start: async () => {},
    send: async (msg) => { await ctx.slack.respond(url, { replace_original: true, response_type: 'ephemeral', ...msg }); },
    opened: async () => { await ctx.slack.respond(url, { delete_original: true }); },
  };
}

/** 질문을 채널에 바로 올리고('확인 중'), 답은 그 스레드에. 창을 열면 질문 글은 지운다 */
function threadOut(ctx: SlackCtx, form: URLSearchParams, thinking: boolean): Out {
  const channel = form.get('channel_id') ?? '', user = form.get('user_id') ?? '';
  const text = (form.get('text') ?? '').trim();
  const fallback = privateOut(ctx);
  let ts: string | null = null, answered = false;
  const question = (loading: boolean) => ({
    text: `${form.get('command') || '/taskbot'} ${text}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `💬 <@${user}>  \`${form.get('command') || '/taskbot'} ${plain(text).slice(0, 2800)}\`` } },
      ...(loading ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: thinking ? '🤖 알아듣는 중이에요…' : '⏳ 확인하는 중이에요…' }] }] : []),
    ],
  });
  return {
    async start() {
      // 봇이 못 들어가는 곳(비공개 채널, 사람끼리 DM)이면 나에게만 보이는 답으로
      const r = await ctx.slack.call('chat.postMessage', { channel, ...question(true) });
      ts = r.ok && typeof r.ts === 'string' ? r.ts : null;
    },
    async send(msg) {
      if (ts) {
        const r = await ctx.slack.call('chat.postMessage', { channel, thread_ts: ts, ...msg });
        if (r.ok) {
          if (!answered) { answered = true; await ctx.slack.call('chat.update', { channel, ts, ...question(false) }); }
          return;
        }
      }
      await fallback.send(msg);
    },
    async opened() {
      if (!ts) return;
      if (!answered) await ctx.slack.call('chat.delete', { channel, ts });
    },
  };
}

function commandInner(form: URLSearchParams, cmd: ReturnType<typeof parseCommand>, ctx: SlackCtx): Handled {
  const slackUser = form.get('user_id') ?? '';
  const out = ctx.out!;
  const say = (text: string) => out.send({ text });
  if (cmd.kind === 'help') return { reply: ephemeral(HELP_TEXT) };
  if (cmd.kind === 'chat') {
    const text = cmd.say === 'thanks' ? '천만에요! 🙂 필요한 거 있으면 또 불러 주세요.' : '안녕하세요! 🙂 `내 업무`, `이번 주 할 일`, `검수 완료` 처럼 말해 주세요. 전체 목록은 `도움말`이에요.';
    return { reply: null, later: async () => { await out.send({ text }); } };
  }
  if (cmd.kind === 'link') {
    return {
      reply: null,
      later: async () => {
        try {
          const { name } = await redeemLinkCode(ctx.db, cmd.code, slackUser, ctx.now);
          await say(`✅ Team Task *${name}* 님 계정과 연결됐어요. 이제 \`@taskbot 내 업무\` 처럼 불러서 쓰면 돼요.`);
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
  if (cmd.kind === 'done') {
    return {
      reply: null,
      later: async () => {
        try { await out.send({ ...(await finishByName(ctx, slackUser, cmd.query)) }); }
        catch (e) { await say(errText(e)); }
      },
    };
  }
  if (cmd.kind === 'mine' || cmd.kind === 'team') {
    // 목록은 나에게만 보이게. 버튼을 누르면 그 자리에서 다시 그려진다
    return {
      reply: null,
      later: async () => {
        try {
          const user = await findUserBySlack(ctx.db, slackUser);
          if (cmd.kind === 'mine' && !user) { await say(NOT_LINKED); return; }
          const msg = cmd.kind === 'mine' ? (await digestMessage(ctx, user!.id)).msg : (await morningMessage(ctx, addDays(kstDate(ctx.now), cmd.days))).msg;
          await out.send({ ...msg });
        } catch (e) { await say(errText(e)); }
      },
    };
  }
  if (cmd.kind === 'delete') {
    return { reply: null, later: () => openDelete(ctx, slackUser, cmd.query, form.get('channel_id') ?? '', form.get('trigger_id'), say) };
  }
  if (cmd.kind === 'edit') {
    // 고칠 업무 고르기(단어로 하나만 찾아지면 바로 수정 창)
    return {
      reply: null,
      later: async () => {
        try {
          const user = await findUserBySlack(ctx.db, slackUser);
          if (!user) { await say(NOT_LINKED); return; }
          const items = await editableTasks(ctx.db, cmd.query);
          if (!items.length) { await say(cmd.query ? `'${cmd.query}' 이(가) 들어간 업무가 없어요.` : '고칠 수 있는 업무가 없어요.'); return; }
          const channel = form.get('channel_id') ?? '';
          const view = items.length === 1 && cmd.query
            ? await editModal(ctx, items[0].id, user, channel)
            : buildPickModal(items, { channel });
          if (!view) { await say('업무를 찾을 수 없어요.'); return; }
          if (!form.get('trigger_id')) { await out.send(openButton('edit', cmd.query, channel, '수정 창 열기')); return; }
          const res = await ctx.slack.call('views.open', { trigger_id: form.get('trigger_id'), view });
          if (res.ok) await out.opened();
          else await say(res.error === 'expired_trigger_id' ? '창을 여는 데 시간이 걸렸어요. 한 번 더 입력해 주세요.' : `창을 열지 못했어요 (${res.error}).`);
        } catch (e) { await say(errText(e)); }
      },
    };
  }
  if (MORE_KINDS.has(cmd.kind)) {
    const text = (form.get('text') ?? '').trim();
    return {
      reply: null,
      later: async () => {
        try {
          const msg = await answerMore(ctx, slackUser, cmd, text);
          if (msg) { await out.send(msg); return; }
          // 팀원 이름이 아니었으면(예: "회의 할 일") 등록으로
          await commandInner(form, { kind: 'create', title: text }, ctx).later?.();
        } catch (e) { await say(errText(e)); }
      },
    };
  }
  if (cmd.kind !== 'create') return { reply: ephemeral(HELP_TEXT) };
  // 업무 등록 창 열기(창은 명령어를 받은 뒤 3초 안에 열어야 한다)
  return {
    reply: null,
    later: async () => {
      try {
        const user = await findUserBySlack(ctx.db, slackUser);
        if (!user) { await say(NOT_LINKED); return; }
        const members = await listActiveMembers(ctx.db);
        const today = kstDate(ctx.now);
        const meta: ModalMeta = { channel: form.get('channel_id') ?? '', asRequest: user.role !== 'admin' };
        let initial: ModalInitial | undefined;
        // 못 알아들은 말: 그렇다고 말하고, 할 일이 맞으면 버튼으로 등록
        const notUnderstood = async () => {
          const value = JSON.stringify({ meta, initial: null, title: cmd.title });
          await out.send({
            text: '잘 못 알아들었어요',
            blocks: [
              { type: 'section', text: { type: 'mrkdwn', text: `🤔 *“${plain(cmd.title).slice(0, 80)}”* 은(는) 잘 못 알아들었어요.\n이렇게 물어보면 알아들어요: \`/taskbot 내 업무\` · \`/taskbot 이번 주 할 일\` · \`/taskbot 민지 할 일\` · \`/taskbot 검수 완료\` · \`/taskbot 금요일 출근\`` } },
              { type: 'context', elements: [{ type: 'mrkdwn', text: '할 일로 등록하려던 거면 아래 버튼을 눌러 주세요. 전체 목록은 `/taskbot 도움말`이에요.' }] },
              { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: '이 말로 업무 등록' }, action_id: 'open_create', value: value.slice(0, 2000) }] },
            ],
          });
        };
        let aiTried = false;
        // 자유로운 말이면 Gemini로 알아듣기. 막히면 알리고 정해진 말(쓴 글자 그대로 제목)로 넘어간다
        if (ctx.interpret && cmd.title) {
          const r = await ctx.interpret(cmd.title, { today, members: members.map((m) => m.name) });
          aiTried = r.ok;
          if (!r.ok) {
            await say(r.reason === 'blocked'
              ? '⚠️ Gemini 무료 한도에 막혀서 정해진 말 방식으로 처리했어요. (`/taskbot 도움말` 에 쓸 수 있는 말이 있어요)'
              : '⚠️ Gemini가 응답하지 않아서 정해진 말 방식으로 처리했어요.');
          } else {
            const ai = r.value;
            if (ai.intent === 'mine') { await out.send({ ...(await digestMessage(ctx, user.id)).msg }); return; }
            if (ai.intent === 'team') { await out.send({ ...(await morningMessage(ctx, addDays(today, ai.days ?? 0))).msg }); return; }
            if (ai.intent === 'done' && ai.query) { await out.send({ ...(await finishByName(ctx, slackUser, ai.query)) }); return; }
            if (ai.intent === 'delete') { await openDelete(ctx, slackUser, ai.query ?? '', meta.channel, form.get('trigger_id'), say); return; }
            if (ai.intent === 'help') { await notUnderstood(); return; }
            initial = initialFromAi(ai, cmd.title, today, members);
          }
        }
        // Gemini 없이도: "오늘 나의 할 일에 교재 검수 추가해 줘" 처럼 등록하라는 말이면 날짜·담당·제목을 뽑아 둔다
        if (!initial) {
          const w = readCreateWords(cmd.title, today, user, members);
          if (w) initial = { title: w.title, description: null, kind: w.dueDate ? 'weekly' : 'dated', startDate: w.startDate, dueDate: w.dueDate, assigneeIds: w.assigneeIds, parts: [] };
        }
        // Gemini 없이 정해진 말로만 읽었는데 질문처럼 보이면: 창을 바로 열지 않는다
        if (!aiTried && looksLikeQuestion(cmd.title)) { await notUnderstood(); return; }
        // 멘션(창을 바로 못 여는 곳): 할 일인지 확실하지 않으면 못 알아들었다고 하고 버튼으로 등록하게
        if (!form.get('trigger_id')) {
          if (!initial) { await notUnderstood(); return; }
          const value = JSON.stringify({ meta, initial, title: cmd.title });
          await out.send({
            text: '업무로 등록할까요?',
            blocks: [
              { type: 'section', text: { type: 'mrkdwn', text: `📝 *업무로 등록할까요?*\n*${plain(initial.title)}*\n🗓️ ${whenLabel(initial)} · 👤 ${initial.assigneeIds.length ? members.filter((m) => initial!.assigneeIds.includes(m.id)).map((m) => m.name).join(', ') : '담당 없음'}` } },
              { type: 'context', elements: [{ type: 'mrkdwn', text: '아니면 무시하셔도 돼요. 쓸 수 있는 말은 `도움말`.' }] },
              { type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: '등록 창 열기' }, action_id: 'open_create', value: value.slice(0, 2000) }] },
            ],
          });
          return;
        }
        const view = buildTaskModal({ title: initial?.title ?? cmd.title, today, members, me: user.id, meta, initial });
        const res = form.get('trigger_id') ? await ctx.slack.call('views.open', { trigger_id: form.get('trigger_id'), view }) : { ok: false, error: 'expired_trigger_id' };
        if (res.ok) { await out.opened(); return; }
        if (res.error !== 'expired_trigger_id') { await say(`창을 열지 못했어요 (${res.error}).`); return; }
        // 알아듣는 데 시간이 걸려 창을 열 시간이 지났으면: 버튼을 누르면 채운 그대로 열린다
        const value = JSON.stringify({ meta, initial: initial ?? null, title: cmd.title });
        await out.send({
          text: '등록 창 열기',
          blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: initial ? `이렇게 알아들었어요: *${initial.title.replace(/[<>&]/g, '')}*${initial.assigneeIds.length ? ` · ${members.filter((m) => initial!.assigneeIds.includes(m.id)).map((m) => m.name).join(', ')}` : ''}` : '창을 여는 데 시간이 걸렸어요.' } },
            { type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: '등록 창 열기' }, action_id: 'open_create', value: value.slice(0, 2000) }] },
          ],
        });
      } catch (e) { await say(errText(e)); }
    },
  };
}

/** Gemini가 알아들은 내용 → 등록 창에 미리 채울 값(이름은 팀원 목록에서만, 날짜가 이상하면 오늘) */
export function initialFromAi(ai: AiIntent, raw: string, today: string, members: { id: number; name: string }[]): ModalInitial {
  const ids = (ai.assignees ?? []).map((n) => members.find((m) => m.name === n) ?? members.find((m) => m.name.includes(n) || n.includes(m.name)))
    .filter((m): m is { id: number; name: string } => !!m).map((m) => m.id);
  const kind = ai.kind === 'weekly' || ai.due ? 'weekly' : 'dated';
  const startDate = ai.date ?? today;
  const dueDate = kind === 'weekly' && ai.due && ai.due >= startDate ? ai.due : null;
  return {
    title: (ai.title ?? raw).slice(0, 100), description: ai.description ?? null, kind, startDate, dueDate,
    assigneeIds: [...new Set(ids)], parts: [],
  };
}

/**
 * 이름으로 업무 끝내기: 오늘 할 일 + 지난 업무 중 아직 안 끝난 것에서 찾는다(내 것을 먼저).
 * 하나면 바로 완료, 여럿이면 골라 누르게, 파트가 있으면 파트 체크 창
 */
async function finishByName(ctx: SlackCtx, slackUser: string, query: string): Promise<Record<string, unknown>> {
  const user = await findUserBySlack(ctx.db, slackUser);
  if (!user) return { text: NOT_LINKED };
  const today = kstDate(ctx.now);
  const norm = (x: string) => x.toLowerCase().replace(/\s+/g, '');
  const q = norm(query);
  const open = [...await getTodayOccurrences(ctx.db, today), ...await getPastOccurrences(ctx.db, today)]
    .filter((o) => o.status !== 'done' && norm(o.title).includes(q));
  const mine = open.filter((o) => isMineToFinish(o, user.id));
  const found = mine.length ? mine : open;
  if (!found.length) return { text: `'${query}' 이(가) 들어간 남은 업무가 없어요. *내 업무* 라고 물어보면 남은 업무를 보여 드려요.` };
  if (found.length === 1 && !found[0].parts.length) {
    const o = found[0];
    await setStatus(ctx.db, user.id, o.taskId, o.occurrenceKey, 'done', ctx.now);
    await syncSlackMessage(ctx, o.taskId);
    return buildTaskList({
      kind: 'd', siteUrl: ctx.siteUrl, head: `✅ *${o.title.replace(/[<>&]/g, '')}* 완료했어요`, text: `✅ ${o.title} 완료했어요`,
      groups: [{ label: '잘못 눌렀으면 되돌리기를 눌러요', items: [itemOf({ ...o, status: 'done' }, { when: whenOf(o) })] }],
    });
  }
  // 파트가 있는 업무 하나: 파트 체크 창을 바로 보여 준다
  if (found.length === 1) {
    const m = await partsMessage(ctx, found[0].taskId, found[0].occurrenceKey);
    if (m) return m;
  }
  return buildTaskList({
    kind: 'd', siteUrl: ctx.siteUrl,
    head: `'${query}' 이(가) 들어간 업무가 ${found.length}개예요. 끝낸 걸 눌러 주세요`,
    text: `'${query}' 업무 고르기`,
    groups: [{ label: '*남은 업무*', items: found.slice(0, 20).map((o) => itemOf(o, { when: whenOf(o) })) }],
  });
}

// ── 봇 DM: 정해진 말만 알아듣고 답한다 ──────────────────────
type SlackEvent = {
  type?: string; challenge?: string;
  event?: { type?: string; channel_type?: string; channel?: string; user?: string; text?: string; bot_id?: string; subtype?: string; ts?: string; thread_ts?: string };
};

export function onEvent(body: SlackEvent, ctx: SlackCtx): Handled {
  // 슬랙 앱에 주소를 처음 넣을 때 확인용
  if (body.type === 'url_verification') return { reply: { challenge: body.challenge } };
  const e = body.event;
  if (body.type === 'event_callback') console.log(`[slack event] ${e?.type ?? '?'}${e?.channel_type ? ` · ${e.channel_type}` : ''}${e?.bot_id ? ' · 봇이 쓴 글(무시)' : ''}`);
  // 채널·스레드에서 봇을 @ 로 부르면: /taskbot 와 똑같이 알아듣고 그 스레드에 답한다(스레드에서는 / 명령어를 못 써서)
  if (body.type === 'event_callback' && e?.type === 'app_mention' && e.user && e.channel && !e.bot_id) {
    return onMention({ bot: (e.text ?? '').match(/<@([A-Z0-9]+)>/)?.[1] ?? '', channel: e.channel, user: e.user, text: (e.text ?? '').replace(/<@[A-Z0-9]+>/g, ' ').trim(), thread: e.thread_ts ?? e.ts ?? '', inThread: !!e.thread_ts && e.thread_ts !== e.ts }, ctx);
  }
  // 멘션 목록에서 '앱' 쪽 taskbot 을 고르면 슬랙이 app_mention 을 안 보낸다(<@B…> 로 붙는다).
  // 채널 글을 받아서 앱 번호로 부른 글도 멘션처럼 처리한다(봇 사용자로 부른 글은 app_mention 이 맡는다)
  if (body.type === 'event_callback' && e?.type === 'message' && (e.channel_type === 'channel' || e.channel_type === 'group')
    && !e.bot_id && !e.subtype && e.user && e.channel && /<@B[A-Z0-9]+>/.test(e.text ?? '')) {
    const ev = e;
    return {
      reply: null,
      later: async () => {
        const me = await botIds(ctx);
        const text = ev.text ?? '';
        if (!me.botId || !text.includes(`<@${me.botId}>`) || (me.userId && text.includes(`<@${me.userId}>`))) return;
        const h = onMention({ bot: me.userId, channel: ev.channel!, user: ev.user!, text: text.replace(/<@[A-Z0-9]+>/g, ' ').trim(), thread: ev.thread_ts ?? ev.ts ?? '', inThread: !!ev.thread_ts && ev.thread_ts !== ev.ts }, ctx);
        await h.later?.();
      },
    };
  }
  // 봇 DM에 사람이 쓴 글만(봇이 보낸 글·수정·삭제 알림은 무시)
  if (body.type !== 'event_callback' || e?.type !== 'message' || e.channel_type !== 'im' || e.bot_id || e.subtype || !e.user || !e.channel) return { reply: null };
  const channel = e.channel, slackUser = e.user, text = (e.text ?? '').trim();
  return {
    reply: null,
    later: async () => {
      const post = (msg: Record<string, unknown>) => ctx.slack.call('chat.postMessage', { channel, ...msg });
      try {
        const cmd = parseCommand(text);
        if (cmd.kind === 'link') {
          const { name } = await redeemLinkCode(ctx.db, cmd.code, slackUser, ctx.now);
          await post({ text: `✅ Team Task *${name}* 님 계정과 연결됐어요. *내 업무* 라고 물어보세요!` });
          return;
        }
        if (cmd.kind === 'unlink') {
          await post({ text: (await unlinkSlack(ctx.db, { slackUserId: slackUser })) ? '연결을 끊었어요.' : '연결된 계정이 없어요.' });
          return;
        }
        if (cmd.kind === 'mine') {
          const user = await findUserBySlack(ctx.db, slackUser);
          if (!user) { await post({ text: NOT_LINKED }); return; }
          await post((await digestMessage(ctx, user.id)).msg);
          return;
        }
        if (cmd.kind === 'done') { await post(await finishByName(ctx, slackUser, cmd.query)); return; }
        if (cmd.kind === 'team') { await post((await morningMessage(ctx, addDays(kstDate(ctx.now), cmd.days))).msg); return; }
        // 그 밖의 말(인사, 등록하려는 말 등)은 할 수 있는 말을 알려 준다
        await post({ text: DM_HELP_TEXT });
      } catch (err) { await post({ text: errText(err) }); }
    },
  };
}

/** 이 봇의 사용자 번호(U…)와 앱 봇 번호(B…). 한 번 물어보고 기억한다 */
let botIdCache: { userId: string; botId: string } | null = null;
async function botIds(ctx: SlackCtx): Promise<{ userId: string; botId: string }> {
  if (botIdCache) return botIdCache;
  const r = await ctx.slack.call('auth.test', {});
  const ids = { userId: typeof r.user_id === 'string' ? r.user_id : '', botId: typeof r.bot_id === 'string' ? r.bot_id : '' };
  if (r.ok) botIdCache = ids;
  return ids;
}

/** "`/taskbot 내 업무`" → "@봇 `내 업무`" (연결은 / 명령어로만 안내) */
function asMention(text: string, bot: string): string {
  return text.replace(/`\/taskbot ([^`]*)`/g, (_all, rest: string) => (bot ? `<@${bot}> \`${rest}\`` : `\`${rest}\``));
}

/** 멘션에서는 창을 바로 못 열어서, 누르면 열리는 버튼 */
function openButton(kind: 'edit' | 'delete', query: string, channel: string, label: string) {
  return {
    text: label,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `아래 버튼을 누르면 ${kind === 'edit' ? '고칠' : '지울'} 업무를 고르는 창이 열려요.` } },
      { type: 'actions', elements: [{ type: 'button', style: kind === 'delete' ? 'danger' : 'primary', text: { type: 'plain_text', text: label }, action_id: 'open_view', value: JSON.stringify({ kind, query, channel }).slice(0, 1900) }] },
    ],
  };
}

function onMention(m: { bot: string; channel: string; user: string; text: string; thread: string; inThread?: boolean }, ctx: SlackCtx): Handled {
  const cmd = parseCommand(m.text);
  const form = new URLSearchParams({ user_id: m.user, channel_id: m.channel, text: m.text });
  ctx.out = {
    start: async () => {},
    send: async (msg) => {
      // 스레드에서는 / 명령어를 못 쓰니 안내 글의 `/taskbot …` 를 @봇 … 으로
      msg = JSON.parse(asMention(JSON.stringify(msg), m.bot)) as typeof msg;
      const r = await ctx.slack.call('chat.postMessage', { channel: m.channel, thread_ts: m.thread, ...msg });
      if (!r.ok) console.warn(`[slack mention] 답을 못 올렸어요: ${r.error} (채널 ${m.channel}${r.error === 'not_in_channel' || r.error === 'channel_not_found' ? ' · 봇을 이 채널에 초대해 주세요' : ''})`);
      else console.log('[slack mention] 답했어요');
    },
    opened: async () => {},
  };
  // 연결·해제 답은 그 사람에게만(다른 사람에게는 안 보이게)
  if (cmd.kind === 'link' || cmd.kind === 'unlink') {
    const thread = ctx.out;
    ctx.out = {
      start: async () => {},
      send: async (msg) => {
        msg = JSON.parse(asMention(JSON.stringify(msg), m.bot)) as typeof msg;
        // 스레드 안에서 물었으면 그 스레드에, 채널에 바로 물었으면 채널에(댓글이 없는 글의 스레드에는 안 보인다)
        const r = await ctx.slack.call('chat.postEphemeral', { channel: m.channel, user: m.user, ...(m.inThread ? { thread_ts: m.thread } : {}), ...msg });
        if (!r.ok) { console.warn(`[slack mention] 나에게만 보이는 답을 못 보냈어요: ${r.error}`); await thread.send(msg); }
      },
      opened: async () => {},
    };
  }
  if (!m.text || cmd.kind === 'help') return { reply: null, later: async () => { await ctx.out!.send({ text: HELP_TEXT }); } };
  let h: Handled;
  try { h = commandInner(form, cmd, ctx); } catch (e) { h = { reply: ephemeral(errText(e)) }; }
  const inner = h.later ?? (async () => { await ctx.out!.send({ text: (h.reply as { text?: string } | null)?.text ?? HELP_TEXT }); });
  // 어디서 멈춰도 답이 없으면 안 되니, 오류는 그 스레드에 알리고 기록에 남긴다
  return { reply: null, later: async () => {
    try { await inner(); } catch (e) {
      console.error('[slack mention] 처리하다 멈췄어요:', e instanceof Error ? e.stack ?? e.message : e);
      await ctx.out!.send({ text: `⚠️ 처리하다 문제가 생겼어요: ${e instanceof Error ? e.message : String(e)}` }).catch(() => {});
    }
  } };
}

// ── 등록 창 제출 · 버튼 ───────────────────────────────────
type Payload = {
  type: string;
  user: { id: string };
  trigger_id?: string;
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
  if (p.type === 'view_submission' && p.view?.callback_id === 'task_edit') {
    const meta = JSON.parse(p.view.private_metadata || '{}') as ModalMeta;
    const read = readTaskModal(p.view.state.values, meta.partIds ?? []);
    if ('errors' in read) return { reply: { response_action: 'errors', errors: read.errors } };
    return { reply: null, later: () => submitEdit(p.user.id, meta, read.input, ctx) };
  }
  if (p.type === 'view_submission' && p.view?.callback_id === 'task_delete') {
    const meta = JSON.parse(p.view.private_metadata || '{}') as { channel: string; taskId: number };
    return { reply: null, later: () => submitDelete(p.user.id, meta, ctx) };
  }
  if (p.type === 'block_actions' && p.view?.callback_id === 'task_pick' && p.actions?.[0]?.action_id === 'pick_task') {
    // 고를 업무를 정하면 같은 창을 수정 창으로 바꾼다
    const view = p.view, act = p.actions[0] as { selected_option?: { value: string } };
    return {
      reply: null,
      later: async () => {
        const user = await findUserBySlack(ctx.db, p.user.id);
        if (!user) return;
        const meta = JSON.parse(view.private_metadata || '{}') as { channel: string; mode?: 'edit' | 'delete' };
        const id = Number(act.selected_option?.value);
        const next = meta.mode === 'delete'
          ? (await deletableTasks(ctx.db, '')).filter((x) => x.id === id).map((x) => buildDeleteConfirm(x, meta.channel))[0]
          : await editModal(ctx, id, user, meta.channel);
        if (next) await ctx.slack.call('views.update', { view_id: view.id, hash: view.hash, view: next });
      },
    };
  }
  if (p.type === 'block_actions' && (p.view?.callback_id === 'task_create' || p.view?.callback_id === 'task_edit')) {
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
    if (act && act.action_id === 'open_view' && act.value) {
      // 멘션으로 부른 수정·삭제: 버튼을 누르면(창을 열 수 있는 순간) /taskbot 와 같은 흐름
      const v = JSON.parse(act.value) as { kind: 'edit' | 'delete'; query: string; channel: string };
      const form = new URLSearchParams({ user_id: p.user.id, channel_id: v.channel, trigger_id: p.trigger_id ?? '', text: '' });
      ctx.out = {
        start: async () => {},
        send: async (msg) => { if (p.response_url) await ctx.slack.respond(p.response_url, { response_type: 'ephemeral', replace_original: false, ...msg }); },
        opened: async () => {},
      };
      return commandInner(form, { kind: v.kind, query: v.query }, ctx);
    }
    if (act && act.action_id === 'open_create' && act.value) {
      const value = act.value;
      return {
        reply: null,
        later: async () => {
          try {
            const { meta, initial, title } = JSON.parse(value) as { meta: ModalMeta; initial: ModalInitial | null; title: string };
            const user = await findUserBySlack(ctx.db, p.user.id);
            if (!user) return;
            const view = buildTaskModal({ title: initial?.title ?? title, today: kstDate(ctx.now), members: await listActiveMembers(ctx.db), me: user.id, meta: { ...meta, asRequest: user.role !== 'admin' }, initial: initial ?? undefined });
            await ctx.slack.call('views.open', { trigger_id: p.trigger_id, view });
          } catch (e) { console.warn('[slack] open_create', e); }
        },
      };
    }
    if (act && act.action_id === 'move_apply') {
      const value = act.value ?? '';
      return {
        reply: null,
        later: async () => {
          const msg = await applyMove(ctx, p.user.id, value, async (t, def, actor) => { await syncSlackMessage(ctx, t); await announceChange(ctx, t, def, actor); }).catch((e) => ({ text: errText(e) }));
          if (p.response_url) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
        },
      };
    }
    if (act && act.action_id === 'assign_apply') {
      const value = act.value ?? '';
      return {
        reply: null,
        later: async () => {
          const msg = await applyAssign(ctx, p.user.id, value, async (t, before, actor, def) => { await notifyAssigned(ctx, t, before, actor); await syncSlackMessage(ctx, t); await announceChange(ctx, t, def, actor); })
            .catch((e) => ({ text: errText(e) }));
          if (p.response_url) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
        },
      };
    }
    if (act && (act.action_id === 'onsite_apply' || act.action_id === 'onsite_cancel')) {
      const value = act.value ?? '';
      return {
        reply: null,
        later: async () => {
          const msg = act.action_id === 'onsite_cancel' ? { text: '출근 바꾸기를 취소했어요.' } : await applyOnsite(ctx, p.user.id, value).catch((e) => ({ text: errText(e) }));
          if (p.response_url) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
        },
      };
    }
    if (act && /^occ_(done|undo)(:|$)/.test(act.action_id) && act.value) {
      const value = act.value;
      return { reply: null, later: () => toggleListItem(p, value, act.action_id.startsWith('occ_done'), ctx) };
    }
    if (act && /^part_(done|undo)(:|$)/.test(act.action_id) && act.value) {
      const value = act.value;
      return { reply: null, later: () => togglePart(p, value, act.action_id.startsWith('part_done'), ctx) };
    }
    if (act && /^parts_open(:|$)/.test(act.action_id) && act.value) {
      const [id, key] = act.value.split('|');
      return { reply: null, later: async () => {
        const msg = await partsMessage(ctx, Number(id), key).catch(() => null);
        if (p.response_url) await ctx.slack.respond(p.response_url, { replace_original: false, response_type: 'ephemeral', ...(msg ?? { text: '파트를 찾지 못했어요. Team Task에서 확인해 주세요.' }) });
      } };
    }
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

/** 멤버가 보낸 승인 요청을 채널 모두에게 알리기(어떤 업무인지 같이). 채널에 못 올리면 본인에게만 */
async function announceRequest(ctx: SlackCtx, channel: string, slackUser: string, input: Parameters<typeof createTask>[2], what: '등록' | '수정') {
  const members = await listActiveMembers(ctx.db);
  const nameOf = (id: number | null | undefined) => members.find((m) => m.id === id)?.name;
  const who = input.assigneeIds.map(nameOf).filter(Boolean).join(', ');
  const lines = [
    `🗓️ ${whenLabel(input)}${input.repeat && input.repeat !== 'none' ? ' · 반복' : ''}`,
    `👤 ${who || '담당 없음'}`,
    ...(input.parts?.length ? [`🧩 파트 ${input.parts.length}개: ${input.parts.map((p) => `${plain(p.title)}${nameOf(p.assigneeId) ? `(${nameOf(p.assigneeId)})` : ''}`).join(', ')}`] : []),
    ...(input.description?.trim() ? [`📝 ${plain(input.description.trim()).slice(0, 600)}`] : []),
  ];
  const text = `🙋 <@${slackUser}> 님이 업무 ${what} *관리자 승인 요청*을 보냈어요`;
  const msg = {
    text: `${text}: ${input.title}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${text}\n*${plain(input.title)}*\n${lines.join('\n')}`.slice(0, 2900) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `관리자가 승인하면 업무에 ${what === '등록' ? '추가' : '반영'}돼요 · <${ctx.siteUrl}/admin/tasks|요청 보기>` }] },
    ],
  };
  const r = channel ? await ctx.slack.call('chat.postMessage', { channel, ...msg }) : { ok: false };
  if (!r.ok) await tellUser(ctx, channel, slackUser, `📝 *${input.title}* ${what} 요청을 보냈어요. 관리자가 승인하면 ${what === '등록' ? '업무에 추가' : '반영'}돼요.`);
}

async function submitTask(slackUser: string, channel: string, input: Parameters<typeof createTask>[2], ctx: SlackCtx) {
  try {
    const user = await findUserBySlack(ctx.db, slackUser);
    if (!user) { await tellUser(ctx, channel, slackUser, NOT_LINKED); return; }
    if (user.role !== 'admin') {
      // 멤버는 사이트와 같게 관리자 승인 요청으로
      await createRequest(ctx.db, user.id, input, ctx.now);
      await announceRequest(ctx, channel, slackUser, input, '등록');
      return;
    }
    const taskId = await createTask(ctx.db, user.id, input);
    const occ = await getOneOffOccurrence(ctx.db, taskId);
    const msg = buildTaskMessage({
      taskId, title: input.title, when: whenLabel(input), assignees: occ?.assignees.map((a) => a.name) ?? [],
      createdBy: user.name, siteUrl: ctx.siteUrl, hasParts: !!occ?.parts.length, parts: partsOf(occ), key: occ?.occurrenceKey, mentions: await mentionsFor(ctx.db, occ),
    });
    // 채널에 올리고, 나중에 완료되면 고칠 수 있게 위치를 남긴다
    let posted = channel ? await ctx.slack.call('chat.postMessage', { channel, ...msg }) : { ok: false, error: 'no_channel' };
    if (!posted.ok) {
      posted = await ctx.slack.call('chat.postMessage', { channel: slackUser, ...msg });
      if (posted.ok && channel) await ctx.slack.call('chat.postMessage', { channel: slackUser, text: '채널에 올리지 못해서 여기로 보냈어요. 비공개 채널이면 그 채널에서 `/invite` 로 봇을 초대해 주세요.' });
    }
    const inChannel = posted.ok && posted.channel !== slackUser;
    if (posted.ok && typeof posted.channel === 'string' && typeof posted.ts === 'string') {
      await ctx.db.update(tasks).set({ slackChannel: posted.channel, slackTs: posted.ts }).where(eq(tasks.id, taskId));
    }
    // 채널 메시지의 @멘션으로 알림이 가므로, 채널에 못 올렸을 때만 담당자에게 DM
    if (!inChannel) await notifyAssigned(ctx, taskId, new Set(), user.id);
  } catch (e) { await tellUser(ctx, channel, slackUser, errText(e)); }
}

/** 사이트에서 만든 업무도 팀 채널(SLACK_DAILY_CHANNEL)에 올린다. 못 올리면 담당자에게 DM */
export async function postSiteTask(ctx: SlackCtx, taskId: number, actorId: number, channel: string | undefined): Promise<void> {
  const def = await snapshotTask(ctx.db, taskId);
  if (!def) return;
  let inChannel = false;
  if (channel) {
    const occ = await getOneOffOccurrence(ctx.db, taskId);
    const [actor] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, actorId));
    const msg = buildTaskMessage({
      taskId, title: def.title, when: whenLabel(def), assignees: occ?.assignees.map((a) => a.name) ?? (await listActiveMembers(ctx.db)).filter((m) => def.assigneeIds.includes(m.id)).map((m) => m.name),
      createdBy: actor?.name ?? '관리자', siteUrl: ctx.siteUrl, hasParts: !!occ?.parts.length, parts: partsOf(occ), key: occ?.occurrenceKey, mentions: await mentionsFor(ctx.db, occ),
    });
    const posted = await ctx.slack.call('chat.postMessage', { channel, ...msg });
    if (posted.ok && typeof posted.channel === 'string' && typeof posted.ts === 'string') {
      inChannel = true;
      await ctx.db.update(tasks).set({ slackChannel: posted.channel, slackTs: posted.ts }).where(eq(tasks.id, taskId));
    } else console.warn(`[slack notify] 새 업무를 채널에 못 올렸어요: ${posted.error}`);
  }
  if (!inChannel) await notifyAssigned(ctx, taskId, new Set(), actorId);
}

const partsOf = (o: Occurrence | null) => o?.parts.map((x) => ({ id: x.id, title: x.title, assignee: x.assignee?.name ?? null, done: x.status === 'done' })) ?? [];

/** 업무 하나의 그날(그 주) 모습 */
async function findOccurrence(db: Db, taskId: number, key: string): Promise<Occurrence | null> {
  const day = (await getDayOccurrences(db, key)).find((o) => o.taskId === taskId && o.occurrenceKey === key);
  if (day) return day;
  return (await getWeekGoals(db, weekStartOf(key))).find((o) => o.taskId === taskId && o.occurrenceKey === key) ?? null;
}

async function partsMessage(ctx: SlackCtx, taskId: number, key: string) {
  const occ = await findOccurrence(ctx.db, taskId, key);
  if (!occ || !occ.parts.length) return null;
  return buildPartsMessage({ taskId, key, title: occ.title, when: whenLabel(occ), parts: partsOf(occ) as PartLine[], siteUrl: ctx.siteUrl, mentions: await mentionsFor(ctx.db, occ) });
}

/** 파트 체크·되돌리기: 파트 창이면 그 창을, 업무 메시지면 그 메시지를 다시 그린다 */
async function togglePart(p: Payload, value: string, done: boolean, ctx: SlackCtx) {
  const say = (text: string) => (p.response_url ? ctx.slack.respond(p.response_url, { ...ephemeral(text), replace_original: false }) : Promise.resolve());
  try {
    const [id, key, partId, src] = value.split('|');
    const user = await findUserBySlack(ctx.db, p.user.id);
    if (!user) { await say(NOT_LINKED); return; }
    await setPartStatus(ctx.db, user.id, Number(partId), key, done ? 'done' : 'todo', ctx.now);
    await syncSlackMessage(ctx, Number(id));
    const msg = src === 'p' ? await partsMessage(ctx, Number(id), key) : await taskMessage(ctx, Number(id));
    if (msg && p.response_url && !(src === 'm' && await isSlackTask(ctx, Number(id)))) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
  } catch (e) { await say(errText(e)); }
}

/** 채널에 올린 업무 메시지가 있는 업무인지(있으면 syncSlackMessage 가 이미 고쳤다) */
async function isSlackTask(ctx: SlackCtx, taskId: number) {
  const [t] = await ctx.db.select({ ts: tasks.slackTs }).from(tasks).where(eq(tasks.id, taskId));
  return !!t?.ts;
}

const keyOf = (o: Pick<Occurrence, 'kind' | 'startDate'>) => (o.kind === 'dated' ? o.startDate : weekStartOf(o.startDate));

async function toggleDone(p: Payload, taskId: number, done: boolean, ctx: SlackCtx) {
  const say = (text: string) => (p.response_url ? ctx.slack.respond(p.response_url, { ...ephemeral(text), replace_original: false }) : Promise.resolve());
  try {
    const user = await findUserBySlack(ctx.db, p.user.id);
    if (!user) { await say(NOT_LINKED); return; }
    const occ = await getOneOffOccurrence(ctx.db, taskId);
    if (!occ) { await say('이 업무는 지워졌거나 찾을 수 없어요.'); return; }
    if (occ.parts.length) { await say('파트가 있는 업무는 메시지의 파트 버튼으로 하나씩 체크해 주세요.'); return; }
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
    siteUrl: ctx.siteUrl, hasParts: occ.parts.length > 0, parts: partsOf(occ), key: occ.occurrenceKey, mentions: await mentionsFor(ctx.db, occ),
    done: occ.status === 'done' && ch ? { by: ch.userName, at: `${Number(kstDate(ch.at).slice(5, 7))}/${Number(kstDate(ch.at).slice(8))} ${formatKstTime(ch.at)}` } : null,
  });
}

/** Team Task에서 상태가 바뀌면 슬랙 메시지도 맞춘다(슬랙에서 만든 업무만) */
/** 고치기 전 업무 모습(바뀐 점을 비교하려고) */
export async function snapshotTask(db: Db, taskId: number): Promise<TaskDefinition | null> {
  return (await listTaskDefinitions(db)).find((d) => d.id === taskId) ?? null;
}

const REPEAT_NAME: Record<string, string> = { none: '반복 없음', daily: '매일', weekly: '매주', biweekly: '격주', monthly: '매월' };

/** 업무가 바뀌면: 슬랙에서 만든 업무의 메시지 스레드에 바뀐 점을 답글로 달고, 관련된 사람을 부른다 */
export async function announceChange(ctx: SlackCtx, taskId: number, before: TaskDefinition | null, actorId: number): Promise<void> {
  if (!before) return;
  const [t] = await ctx.db.select({ ch: tasks.slackChannel, ts: tasks.slackTs }).from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!t?.ch || !t.ts) return;
  const after = await snapshotTask(ctx.db, taskId);
  if (!after) return;
  const members = await listActiveMembers(ctx.db);
  const nameOf = (id: number | null | undefined) => (id ? members.find((m) => m.id === id)?.name ?? '?' : '없음');
  const names = (ids: number[]) => (ids.length ? ids.map(nameOf).join(', ') : '없음');
  const lines: string[] = [];
  if (before.title !== after.title) lines.push(`이름: ${plain(before.title)} → *${plain(after.title)}*`);
  const w0 = whenLabel(before), w1 = whenLabel(after);
  if (w0 !== w1) lines.push(`${after.kind === 'weekly' ? '기간' : '날짜'}: ${w0} → *${w1}*`);
  if ((before.repeat ?? 'none') !== (after.repeat ?? 'none')) lines.push(`반복: ${REPEAT_NAME[before.repeat ?? 'none'] ?? before.repeat} → *${REPEAT_NAME[after.repeat ?? 'none'] ?? after.repeat}*`);
  const a0 = [...before.assigneeIds].sort().join(), a1 = [...after.assigneeIds].sort().join();
  if (a0 !== a1) lines.push(`담당: ${names(before.assigneeIds)} → *${names(after.assigneeIds)}*`);
  const p0 = (before.parts ?? []).map((p) => `${p.title}|${p.assigneeId ?? ''}`).join(';');
  const p1 = (after.parts ?? []).map((p) => `${p.title}|${p.assigneeId ?? ''}`).join(';');
  if (p0 !== p1) {
    const show = (ps: TaskDefinition['parts']) => (ps?.length ? ps.map((p) => `${plain(p.title)}(${nameOf(p.assigneeId)})`).join(', ') : '없음');
    lines.push(`파트: ${show(before.parts)} → *${show(after.parts)}*`);
  }
  if ((before.description ?? '').trim() !== (after.description ?? '').trim()) lines.push('설명을 고쳤어요');
  if (!lines.length) return;
  // 부를 사람: 고치기 전·후 담당자와 파트 담당자(고친 사람은 빼고, 슬랙을 연결한 사람만)
  const ids = new Set<number>([...before.assigneeIds, ...after.assigneeIds, ...[...(before.parts ?? []), ...(after.parts ?? [])].flatMap((p) => (p.assigneeId ? [p.assigneeId] : []))]);
  ids.delete(actorId);
  const rows = await ctx.db.select({ id: users.id, slack: users.slackUserId }).from(users).where(inArray(users.id, [...ids, actorId]));
  const slackOf = new Map(rows.filter((r) => r.slack).map((r) => [r.id, r.slack!]));
  const actor = slackOf.get(actorId) ? `<@${slackOf.get(actorId)}>` : nameOf(actorId);
  const tag = [...ids].map((id) => slackOf.get(id)).filter(Boolean).map((s) => `<@${s}>`).join(' ');
  const text = `✏️ ${actor} 님이 업무를 바꿨어요\n${lines.map((l) => `• ${l}`).join('\n')}${tag ? `\n${tag}` : ''}`;
  await ctx.slack.call('chat.postMessage', { channel: t.ch, thread_ts: t.ts, text: text.slice(0, 3500) });
}

export async function syncSlackMessage(ctx: SlackCtx, taskId: number): Promise<void> {
  const [t] = await ctx.db.select({ ch: tasks.slackChannel, ts: tasks.slackTs }).from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!t?.ch || !t.ts) return;
  const msg = await taskMessage(ctx, taskId);
  if (msg) await ctx.slack.call('chat.update', { channel: t.ch, ts: t.ts, ...msg });
}

/** 담당자 이름 → 슬랙 계정(연결한 사람만) */
async function mentionsFor(db: Db, occ: Occurrence | null): Promise<Record<string, string>> {
  const ids = [...new Set([...(occ?.assignees.map((a) => a.id) ?? []), ...(occ?.parts.map((p) => p.assignee?.id).filter((x): x is number => !!x) ?? [])])];
  if (!ids.length) return {};
  const rows = await db.select({ name: users.name, slack: users.slackUserId }).from(users).where(and(inArray(users.id, ids), isNotNull(users.slackUserId)));
  return Object.fromEntries(rows.map((r) => [r.name, r.slack!]));
}

/** 업무 담당 + 파트 담당 (반복 업무도) */
export async function assigneeIdsOf(db: Db, taskId: number): Promise<Set<number>> {
  const [a, p] = await Promise.all([
    db.select({ id: taskAssignees.userId }).from(taskAssignees).where(eq(taskAssignees.taskId, taskId)),
    db.select({ id: taskParts.assigneeId }).from(taskParts).where(eq(taskParts.taskId, taskId)),
  ]);
  return new Set([...a.map((x) => x.id), ...p.map((x) => x.id).filter((x): x is number => x !== null)]);
}

/** 새로 담당이 된 사람(before에 없던 사람, 배정한 본인 빼고)에게 슬랙 DM */
export async function notifyAssigned(ctx: SlackCtx, taskId: number, before: Set<number>, actorId: number): Promise<void> {
  const now = await assigneeIdsOf(ctx.db, taskId);
  const fresh = [...now].filter((id) => !before.has(id) && id !== actorId);
  if (!fresh.length) return;
  const [task] = await ctx.db.select().from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!task) return;
  const [actor] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, actorId));
  const people = await ctx.db.select({ id: users.id, slack: users.slackUserId }).from(users)
    .where(and(inArray(users.id, fresh), isNotNull(users.slackUserId), eq(users.status, 'active')));
  if (!people.length) return;
  const parts = await ctx.db.select({ title: taskParts.title, who: taskParts.assigneeId }).from(taskParts).where(eq(taskParts.taskId, taskId));
  const when = task.repeat === 'none' ? whenLabel(task) : `↻ 반복 업무 · ${formatDateLabel(task.startDate)}부터`;
  for (const p of people) {
    const dm = buildAssignedDM({
      taskId, title: task.title, when, by: actor?.name ?? '관리자', siteUrl: ctx.siteUrl,
      myParts: parts.filter((x) => x.who === p.id).map((x) => x.title),
      canComplete: task.repeat === 'none' && parts.length === 0,
    });
    await ctx.slack.call('chat.postMessage', { channel: p.slack, ...dm });
  }
}

/** 슬랙에서 고칠 수 있는 업무: 반복 없는 업무, 최근 날짜부터(단어가 있으면 제목에 그 단어가 든 것) */
async function editableTasks(db: Db, query: string): Promise<{ id: number; label: string }[]> {
  const rows = await db.select({ id: tasks.id, title: tasks.title, start: tasks.startDate, due: tasks.dueDate }).from(tasks)
    .where(and(isNull(tasks.deletedAt), eq(tasks.repeat, 'none')));
  const q = query.toLowerCase();
  return rows.filter((r) => !q || r.title.toLowerCase().includes(q))
    .sort((a, b) => (b.due ?? b.start).localeCompare(a.due ?? a.start) || b.id - a.id)
    .slice(0, 100)
    .map((r) => ({ id: r.id, label: `${formatDateLabel(r.due ?? r.start)} ${r.title}` }));
}

/** 지울 수 있는 업무(반복 업무 포함) */
async function deletableTasks(db: Db, query: string): Promise<{ id: number; title: string; label: string }[]> {
  const rows = await db.select({ id: tasks.id, title: tasks.title, start: tasks.startDate, due: tasks.dueDate, repeat: tasks.repeat }).from(tasks)
    .where(isNull(tasks.deletedAt));
  const q = query.toLowerCase().replace(/\s+/g, '');
  return rows.filter((r) => !q || r.title.toLowerCase().replace(/\s+/g, '').includes(q))
    .sort((a, b) => (b.due ?? b.start).localeCompare(a.due ?? a.start) || b.id - a.id)
    .slice(0, 100)
    .map((r) => ({ id: r.id, title: r.title, label: `${formatDateLabel(r.due ?? r.start)}${r.repeat !== 'none' ? ' ↻반복' : ''} ${r.title}` }));
}

/** /taskbot 삭제: 관리자만. 하나만 찾아지면 바로 확인 창, 아니면 고르기 창 */
async function openDelete(ctx: SlackCtx, slackUser: string, query: string, channel: string, trigger: string | null, say: (t: string) => Promise<unknown>) {
  try {
    const user = await findUserBySlack(ctx.db, slackUser);
    if (!user) { await say(NOT_LINKED); return; }
    if (user.role !== 'admin') { await say('업무 삭제는 관리자만 할 수 있어요. 지워야 할 업무가 있으면 관리자에게 알려 주세요.'); return; }
    const items = await deletableTasks(ctx.db, query);
    if (!items.length) { await say(query ? `'${query}' 이(가) 들어간 업무가 없어요.` : '지울 업무가 없어요.'); return; }
    const view = items.length === 1 && query ? buildDeleteConfirm(items[0], channel) : buildPickModal(items, { channel, mode: 'delete' });
    if (!trigger) { await ctx.out?.send(openButton('delete', query, channel, '삭제 창 열기')); return; }
    const res = await ctx.slack.call('views.open', { trigger_id: trigger, view });
    if (!res.ok) await say(res.error === 'expired_trigger_id' ? '창을 여는 데 시간이 걸렸어요. 한 번 더 입력해 주세요.' : `창을 열지 못했어요 (${res.error}).`);
    else await ctx.out?.opened();
  } catch (e) { await say(errText(e)); }
}

async function submitDelete(slackUser: string, meta: { channel: string; taskId: number }, ctx: SlackCtx) {
  try {
    const user = await findUserBySlack(ctx.db, slackUser);
    if (!user || user.role !== 'admin') { await tellUser(ctx, meta.channel, slackUser, '업무 삭제는 관리자만 할 수 있어요.'); return; }
    const [t] = await ctx.db.select({ title: tasks.title, ch: tasks.slackChannel, ts: tasks.slackTs }).from(tasks)
      .where(and(eq(tasks.id, meta.taskId), isNull(tasks.deletedAt)));
    if (!t) { await tellUser(ctx, meta.channel, slackUser, '이미 지워진 업무예요.'); return; }
    await deleteTask(ctx.db, meta.taskId, ctx.now);
    // 슬랙에서 등록한 업무면 채널 메시지도 '지웠어요'로
    if (t.ch && t.ts) await ctx.slack.call('chat.update', { channel: t.ch, ts: t.ts, text: `🗑️ ~${t.title}~ 업무를 지웠어요`, blocks: [] });
    await tellUser(ctx, meta.channel, slackUser, `🗑️ *${t.title}* 업무를 지웠어요.`);
  } catch (e) { await tellUser(ctx, meta.channel, slackUser, errText(e)); }
}

/** 그 업무 내용으로 채운 수정 창 */
async function editModal(ctx: SlackCtx, taskId: number, user: { id: number; role: 'member' | 'admin' }, channel: string) {
  const def = (await listTaskDefinitions(ctx.db)).find((d) => d.id === taskId);
  if (!def || def.repeat !== 'none') return null;
  const members = await listActiveMembers(ctx.db);
  return buildTaskModal({
    title: def.title, today: kstDate(ctx.now), members, me: user.id,
    meta: { channel, asRequest: user.role !== 'admin', taskId, parts: def.parts.length, partIds: def.parts.map((x) => x.id as number) },
    initial: {
      title: def.title, description: def.description, kind: def.kind, startDate: def.startDate, dueDate: def.dueDate,
      assigneeIds: def.assigneeIds, parts: def.parts,
    },
  });
}

async function submitEdit(slackUser: string, meta: ModalMeta, input: Parameters<typeof createTask>[2], ctx: SlackCtx) {
  const channel = meta.channel;
  try {
    const user = await findUserBySlack(ctx.db, slackUser);
    if (!user) { await tellUser(ctx, channel, slackUser, NOT_LINKED); return; }
    const taskId = meta.taskId!;
    if (user.role !== 'admin') {
      await createRequest(ctx.db, user.id, input, ctx.now, taskId);
      await announceRequest(ctx, channel, slackUser, input, '수정');
      return;
    }
    const before = await assigneeIdsOf(ctx.db, taskId);
    const snap = await snapshotTask(ctx.db, taskId);
    await updateTask(ctx.db, taskId, input);
    await tellUser(ctx, channel, slackUser, `✏️ *${input.title}* 업무를 고쳤어요.`);
    await notifyAssigned(ctx, taskId, before, user.id);
    await syncSlackMessage(ctx, taskId);
    await announceChange(ctx, taskId, snap, user.id);
  } catch (e) { await tellUser(ctx, channel, slackUser, errText(e)); }
}

const whenOf = (o: Occurrence) => (o.kind === 'weekly' && o.dueDate ? `~${formatDateLabel(o.dueDate)}` : formatDateLabel(o.kind === 'weekly' ? o.startDate : o.occurrenceKey));
const itemOf = (o: Occurrence, extra: Partial<ListItem> = {}): ListItem => ({
  taskId: o.taskId, key: o.occurrenceKey, title: o.title, parts: o.parts.length, done: o.status === 'done', ...extra,
});

/** 한 사람의 저녁 목록(아직 안 끝낸 것). 목록을 미리 받아 두면 여러 사람에게 보낼 때 다시 읽지 않는다 */
async function digestMessage(ctx: SlackCtx, userId: number, lists?: { today: Occurrence[]; past: Occurrence[] }) {
  const today = kstDate(ctx.now);
  const l = lists ?? { today: await getTodayOccurrences(ctx.db, today), past: await getPastOccurrences(ctx.db, today) };
  const mine = (list: Occurrence[]) => list.filter((o) => isMineToFinish(o, userId)).map((o) => itemOf(o, { when: whenOf(o) }));
  const t = mine(l.today), past = mine(l.past);
  return { count: t.length + past.length, msg: buildDigest({ dateLabel: formatDateLabel(today), today: t, past, siteUrl: ctx.siteUrl }) };
}

/** 매일 저녁: 슬랙을 연결한 사람마다 아직 안 끝낸 업무를 DM으로(없으면 안 보냄). 보낸 사람 수 */
export async function sendDailyDigest(ctx: SlackCtx): Promise<number> {
  const today = kstDate(ctx.now);
  const people = await ctx.db.select({ id: users.id, slack: users.slackUserId }).from(users)
    .where(and(isNotNull(users.slackUserId), eq(users.status, 'active')));
  if (!people.length) { console.log('[slack digest] 슬랙을 연결한 사람이 없어요'); return 0; }
  const lists = { today: await getTodayOccurrences(ctx.db, today), past: await getPastOccurrences(ctx.db, today) };
  let sent = 0, withTasks = 0;
  const failed: string[] = [];
  for (const p of people) {
    const { count, msg } = await digestMessage(ctx, p.id, lists);
    if (!count) continue;
    withTasks += 1;
    try {
      const r = await ctx.slack.call('chat.postMessage', { channel: p.slack, ...msg });
      if (r.ok) sent += 1; else failed.push(String(r.error));
    } catch (e) { failed.push(e instanceof Error ? e.message : String(e)); } // 한 사람이 실패해도 다음 사람은 보낸다
  }
  // Vercel 기록에서 한 줄로 확인: 연결한 사람 / 남은 업무가 있는 사람 / 보낸 수 / 실패 이유
  console.log(`[slack digest] 연결 ${people.length}명 · 남은 업무 있는 사람 ${withTasks}명 · 보냄 ${sent}명${failed.length ? ` · 실패: ${failed.join(', ')}` : ''}`);
  return sent;
}

/** 아침 채널 목록(지금 상태). 오늘 할 일도 지난 업무도 없으면 count 0 */
async function morningMessage(ctx: SlackCtx, date?: string) {
  const today = kstDate(ctx.now);
  const day = date ?? today;
  // 오늘이면 지난 업무도, 다른 날이면 그날 할 일만
  const [items, past] = await Promise.all([getTodayOccurrences(ctx.db, day), day === today ? getPastOccurrences(ctx.db, today) : Promise.resolve([])]);
  const ids = [...new Set([...items, ...past].flatMap((o) => o.assignees.map((a) => a.id)))];
  const rows = ids.length
    ? await ctx.db.select({ name: users.name, slack: users.slackUserId }).from(users).where(and(inArray(users.id, ids), isNotNull(users.slackUserId)))
    : [];
  const msg = buildMorningPost({
    dateLabel: formatDateLabel(day), siteUrl: ctx.siteUrl, kind: day === today ? 'm' : `m@${day}`,
    mentions: Object.fromEntries(rows.map((r) => [r.name, r.slack!])),
    items: items.map((o) => itemOf(o, { who: o.assignees.map((a) => a.name), due: !!o.dueHere })),
    past: past.map((o) => itemOf(o, { who: o.assignees.map((a) => a.name), when: whenOf(o) })),
  });
  return { today: items.length, past: past.length, msg };
}

/** 매일 아침: 정한 채널에 오늘 팀 전체 할 일 + 지난 업무(둘 다 없으면 안 올림). 올린 업무 수 */
export async function sendMorningPost(ctx: SlackCtx, channel: string): Promise<number> {
  const { today, past, msg } = await morningMessage(ctx);
  if (!today && !past) { console.log('[slack morning] 오늘 할 일도 지난 업무도 없어서 안 올렸어요'); return 0; }
  const r = await ctx.slack.call('chat.postMessage', { channel, ...msg });
  console.log(r.ok ? `[slack morning] 오늘 ${today}개 · 지난 업무 ${past}개 올렸어요` : `[slack morning] 못 올렸어요: ${r.error}`);
  return r.ok ? today + past : 0;
}

/** 목록의 [완료]/[되돌리기]: 그 회차만 바꾸고 목록을 다시 그린다 */
async function toggleListItem(p: Payload, value: string, done: boolean, ctx: SlackCtx) {
  const say = (text: string) => (p.response_url ? ctx.slack.respond(p.response_url, { ...ephemeral(text), replace_original: false }) : Promise.resolve());
  try {
    const [kind, id, key] = value.split('|');
    const user = await findUserBySlack(ctx.db, p.user.id);
    if (!user) { await say(NOT_LINKED); return; }
    await setStatus(ctx.db, user.id, Number(id), key, done ? 'done' : 'todo', ctx.now);
    await syncSlackMessage(ctx, Number(id)); // 슬랙에서 만든 업무면 그 메시지도
    const msg = kind.startsWith('q:') ? await redrawMore(ctx, p.user.id, kind)
      : kind.startsWith('m') ? (await morningMessage(ctx, kind.split('@')[1])).msg : (await digestMessage(ctx, user.id)).msg;
    if (!msg) return;
    if (p.response_url) await ctx.slack.respond(p.response_url, { replace_original: true, ...msg });
  } catch (e) { await say(errText(e)); }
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
