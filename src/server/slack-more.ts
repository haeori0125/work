import type { TaskDefinition } from '@/lib/tasks';
// 슬랙 /task: 목록 질문(이번 주·요일·사람·밀린 업무·마감·강의)과 상태 바꾸기, 현장 출근 바꾸기
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { users } from '@/db/schema';
import { listActiveMembers } from '@/lib/members';
import { getOnsiteDays, setChange } from '@/lib/onsite';
import { SLOT_INFO } from '@/lib/onsite-shared';
import { buildTaskList, isMe, parseCommand, readRange, resolveDay, type ListItem, type SlackCommand } from '@/lib/slack';
import { createRequest } from '@/lib/requests';
import { findUserBySlack } from '@/lib/slack-link';
import {
  getPastOccurrences, getTodayOccurrences, getWeekGoals, getWeekView, isMineToFinish, listTaskDefinitions, setStatus, updateTask, type Occurrence,
} from '@/lib/tasks';
import { addDays, formatDateLabel, kstDate, kstWeekday, weekStartOf } from '@/lib/time';
import type { SlackCtx } from './slack';

type Msg = Record<string, unknown>;
type User = { id: number; name: string; role: string };

const whenOf = (o: Occurrence) => (o.kind === 'weekly' && o.dueDate ? `~${formatDateLabel(o.dueDate)}` : formatDateLabel(o.kind === 'weekly' ? o.startDate : o.occurrenceKey));
const itemOf = (o: Occurrence, extra: Partial<ListItem> = {}): ListItem => ({
  taskId: o.taskId, key: o.occurrenceKey, title: o.title, parts: o.parts.length, done: o.status === 'done', ...extra,
});
/** 그 사람이 맡은 업무(업무 담당이거나 파트 담당) */
const assignedTo = (o: Occurrence, uid: number) => o.ownerIds.includes(uid) || o.parts.some((p) => p.assignee?.id === uid);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');

async function mentionsOf(ctx: SlackCtx, occs: Occurrence[]): Promise<Record<string, string>> {
  const ids = [...new Set(occs.flatMap((o) => o.assignees.map((a) => a.id)))];
  if (!ids.length) return {};
  const rows = await ctx.db.select({ name: users.name, slack: users.slackUserId }).from(users).where(and(inArray(users.id, ids), isNotNull(users.slackUserId)));
  return Object.fromEntries(rows.map((r) => [r.name, r.slack!]));
}

/** 이 파일이 맡는 명령인지 */
export const MORE_KINDS = new Set(['info', 'move', 'handoff', 'assign', 'week', 'day', 'overdue', 'deadline', 'person', 'undo', 'doing', 'lecture', 'onsite', 'onsiteWeek', 'onsiteNext']);

/**
 * 목록 질문에 답한다. 버튼을 누르면 같은 질문으로 다시 그리도록 kind 에 질문을 담는다('q:질문').
 * 팀원 이름이 아닌 'person' 처럼 알아듣지 못하면 null
 */
export async function answerMore(ctx: SlackCtx, slackUser: string, cmd: SlackCommand, text: string): Promise<Msg | null> {
  const user = await findUserBySlack(ctx.db, slackUser) as User | null;
  const today = kstDate(ctx.now);
  const kind = `q:${text.replace(/\|/g, ' ').slice(0, 200)}`;
  const needUser = (c: SlackCommand) => ('mine' in c && c.mine) || c.kind === 'undo' || c.kind === 'doing' || c.kind === 'onsite' || c.kind === 'assign' || c.kind === 'move' || c.kind === 'handoff';
  if (needUser(cmd) && !user) return { text: NOT_LINKED_TEXT };
  const list = async (head: string, groups: { label: string; items: Occurrence[]; when?: boolean; who?: boolean }[]) => {
    const all = groups.flatMap((g) => g.items);
    return buildTaskList({
      kind, siteUrl: ctx.siteUrl, head, text: head.replace(/\*/g, ''), mentions: await mentionsOf(ctx, all),
      groups: groups.map((g) => ({
        label: g.label,
        items: g.items.map((o) => itemOf(o, { ...(g.when ? { when: whenOf(o) } : {}), ...(g.who !== false ? { who: o.assignees.map((a) => a.name) } : {}), due: !!o.dueHere })),
      })),
    });
  };
  // "민지 이번 주 할 일": 그 사람 것만
  let other: { id: number; name: string } | null = null;
  if ('who' in cmd && cmd.who && cmd.kind !== 'lecture') {
    other = findMember(await listActiveMembers(ctx.db), cmd.who);
    if (!other) return null;
  }
  const mineOnly = (c: SlackCommand, occs: Occurrence[]) => (other ? occs.filter((o) => assignedTo(o, other!.id))
    : 'mine' in c && c.mine && user ? occs.filter((o) => assignedTo(o, user.id)) : occs);
  const whose = (c: SlackCommand) => (other ? `${other.name} 님 ` : 'mine' in c && c.mine ? '내 ' : '');

  switch (cmd.kind) {
    case 'week': {
      const monday = addDays(weekStartOf(today), cmd.offset * 7);
      const [view, goals] = await Promise.all([getWeekView(ctx.db, monday), getWeekGoals(ctx.db, monday)]);
      const name = cmd.offset === 1 ? '다음 주' : cmd.offset === -1 ? '지난주' : '이번 주';
      const keep = (xs: typeof goals) => (cmd.left ? xs.filter((o) => o.status !== 'done') : xs);
      const days = Object.entries(view).map(([d, occs]) => ({ label: `*${formatDateLabel(d)}*${d === today ? ' · 오늘' : ''}`, items: keep(mineOnly(cmd, occs)) }))
        .filter((d) => !cmd.left || d.items.length);
      const g = keep(mineOnly(cmd, goals));
      const n = days.reduce((s, d) => s + d.items.length, 0) + g.length;
      if (cmd.left && !n) return { text: `🎉 *${name} ${whose(cmd)}남은 할 일이 없어요*` };
      return list(`🗓️ *${name} ${whose(cmd)}${cmd.left ? '남은 ' : ''}할 일 ${n}개* · ${formatDateLabel(monday)} ~ ${formatDateLabel(addDays(monday, 6))}`,
        [{ label: `*${name} 기간 업무*`, items: g, when: true }, ...days]);
    }
    case 'day': {
      const date = resolveDay(cmd.when, today);
      if (!date) return { text: `'${cmd.when}' 이 언제인지 모르겠어요. \`/taskbot 금요일\`, \`/taskbot 12/26\` 처럼 써 주세요.` };
      const occs = mineOnly(cmd, await getTodayOccurrences(ctx.db, date));
      return list(`📅 *${formatDateLabel(date)} ${whose(cmd)}할 일 ${occs.length}개*`, [{ label: '*할 일*', items: occs }]);
    }
    case 'overdue': {
      const occs = mineOnly(cmd, await getPastOccurrences(ctx.db, today))
        .filter((o) => (other ? isMineToFinish(o, other.id) : !('mine' in cmd && cmd.mine && user) || isMineToFinish(o, user!.id)));
      return list(occs.length ? `⏰ *밀린 ${whose(cmd)}업무 ${occs.length}개* · 날짜가 지났는데 아직 안 끝났어요` : '🎉 *밀린 업무가 없어요*',
        [{ label: '*지난 업무*', items: occs, when: true }]);
    }
    case 'deadline': {
      const end = addDays(today, 7);
      const weeks = [weekStartOf(today), addDays(weekStartOf(today), 7)];
      const seen = new Set<string>();
      const occs = mineOnly(cmd, (await Promise.all(weeks.map((w) => getWeekGoals(ctx.db, w)))).flat())
        .filter((o) => o.dueDate && o.dueDate >= today && o.dueDate <= end && o.status !== 'done')
        .filter((o) => { const k = `${o.taskId}|${o.occurrenceKey}`; if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
      return list(occs.length ? `⏳ *7일 안에 마감인 ${whose(cmd)}업무 ${occs.length}개*` : '😌 *7일 안에 마감인 업무가 없어요*',
        [{ label: '*마감 임박*', items: occs, when: true }]);
    }
    case 'person': {
      const members = await listActiveMembers(ctx.db);
      const p = findMember(members, cmd.name);
      if (!p) return null;
      const [t, past] = await Promise.all([getTodayOccurrences(ctx.db, today), getPastOccurrences(ctx.db, today)]);
      const open = (l: Occurrence[]) => l.filter((o) => isMineToFinish(o, p.id));
      const a = open(t), b = open(past);
      return list(a.length + b.length ? `👤 *${p.name} 님이 아직 안 끝낸 업무 ${a.length + b.length}개*` : `🎉 *${p.name} 님은 남은 업무가 없어요*`,
        [{ label: '*오늘 할 일*', items: a, who: false }, { label: '*지난 업무*', items: b, when: true, who: false }]);
    }
    case 'undo':
    case 'doing':
      return changeStatus(ctx, user!, cmd.kind, cmd.query, kind);
    case 'lecture': {
      let personId: number | null = null, personName = '', branch = '';
      if (cmd.who) {
        const p = findMember(await listActiveMembers(ctx.db), cmd.who);
        // 팀원이 아니면 지점 이름으로("다음 주 강남 누구 나와")
        if (p) { personId = p.id; personName = p.name; } else branch = cmd.who.replace(/(?:지점|점)$/, '');
      } else if (cmd.mine) {
        if (!user) return { text: NOT_LINKED_TEXT };
        personId = user.id; personName = user.name;
      }
      if (cmd.range) {
        const r = readRange(cmd.range, today);
        if (r) return lectureRange(ctx, r.from, r.to, personId, personName, branch);
      }
      if (cmd.when) {
        const date = cmd.when === '오늘' ? today : cmd.when === '내일' ? addDays(today, 1) : cmd.when === '모레' ? addDays(today, 2) : resolveDay(cmd.when, today);
        if (date) return dayLectures(ctx, date, personId, personName, branch);
      }
      return lectureList(ctx, cmd.offset, personId, personName, branch);
    }
    case 'onsite':
      return planOnsite(ctx, user!, cmd.text);
    case 'assign':
      return planAssign(ctx, user!, cmd.text);
    case 'onsiteWeek': {
      // 물어볼 때의 한 주는 월요일~일요일 (목요일 행정업무 글만 목~수)
      const today = kstDate(ctx.now);
      const thu = addDays(weekStartOf(today), (cmd.offset ?? 0) * 7);
      return (await weeklyOnsiteMessage(ctx, thu, { changesOnly: !!cmd.changes, label: cmd.offset === 1 ? '다음 주' : cmd.offset === -1 ? '지난주' : '이번 주' })).msg;
    }
    case 'onsiteNext': {
      let id: number, name: string;
      if (cmd.who) {
        const p = findMember(await listActiveMembers(ctx.db), cmd.who);
        if (!p) return { text: `'${cmd.who}' 님을 팀원에서 찾지 못했어요.` };
        id = p.id; name = p.name;
      } else {
        if (!user) return { text: NOT_LINKED_TEXT };
        id = user.id; name = user.name;
      }
      return nextOnsite(ctx, id, name);
    }
    case 'info': {
      // "민지 마감 언제야"처럼 이름이 사람이면 그 사람 목록으로
      if (findMember(await listActiveMembers(ctx.db), cmd.query)) return answerMore(ctx, slackUser, { kind: 'person', name: cmd.query }, kind);
      return taskInfo(ctx, cmd.query);
    }
    case 'move':
      return planMove(ctx, user!, cmd.query, cmd.when);
    case 'handoff':
      return planHandoff(ctx, user!, cmd.query, cmd.to);
    default:
      return null;
  }
}

const NOT_LINKED_TEXT = '먼저 Team Task 계정과 연결해 주세요. Team Task → 설정 → *슬랙 연결*에서 코드를 받아 `/taskbot 연결 123456` 처럼 입력하면 돼요. (`@taskbot 연결 123456` 도 돼요)';

/** 버튼을 누른 뒤 다시 그리기 */
export async function redrawMore(ctx: SlackCtx, slackUser: string, kind: string): Promise<Msg | null> {
  if (!kind.startsWith('q:')) return null;
  const text = kind.slice(2);
  return answerMore(ctx, slackUser, parseCommand(text), text);
}

/** "민지" → 김민지 (성 없이 불러도) */
export function findMember<T extends { id: number; name: string }>(members: T[], raw: string): T | null {
  const n0 = norm(raw).replace(/(님|씨)$/, '');
  if (!n0) return null;
  // "이현은"처럼 이름 끝 글자가 조사처럼 보여도: 그대로 먼저, 안 되면 끝 조사를 뗀 이름으로
  for (const n of [n0, n0.replace(/(?:은|는|이|가|의)$/, '')]) {
    if (n.length < 2) continue;
    const m = members.find((x) => norm(x.name) === n) ?? members.find((x) => x.name.length >= 3 && norm(x.name.slice(1)) === n);
    if (m) return m;
  }
  return null;
}

/** "검수 시작", "검수 취소": 오늘·이번 주·지난 업무에서 이름으로 찾아 상태를 바꾼다(내 것을 먼저) */
async function changeStatus(ctx: SlackCtx, user: User, mode: 'undo' | 'doing', query: string, kind: string): Promise<Msg> {
  const today = kstDate(ctx.now);
  const monday = weekStartOf(today);
  const [t, past, view, goals] = await Promise.all([
    getTodayOccurrences(ctx.db, today), getPastOccurrences(ctx.db, today), getWeekView(ctx.db, monday), getWeekGoals(ctx.db, monday),
  ]);
  const seen = new Set<string>();
  const q = norm(query);
  const all = [...t, ...past, ...Object.values(view).flat(), ...goals]
    .filter((o) => { const k = `${o.taskId}|${o.occurrenceKey}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .filter((o) => norm(o.title).includes(q))
    .filter((o) => (mode === 'undo' ? o.status !== 'todo' : o.status === 'todo'));
  const mine = all.filter((o) => assignedTo(o, user.id));
  const found = mine.length ? mine : all;
  const what = mode === 'undo' ? '되돌릴' : '시작할';
  if (!found.length) return { text: `'${query}' 이(가) 들어간 ${what} 업무가 없어요.` };
  if (found.length > 1) {
    return buildTaskList({
      kind, siteUrl: ctx.siteUrl, head: `'${query}' 이(가) 들어간 업무가 ${found.length}개예요. 아래에서 골라 주세요.`, text: '업무 고르기',
      groups: [{ label: '*업무*', items: found.slice(0, 20).map((o) => itemOf(o, { when: whenOf(o) })) }],
    });
  }
  const o = found[0];
  if (o.parts.length) return { text: `*${o.title}* 은(는) 파트가 있어서 Team Task에서 파트마다 체크해 주세요.\n${ctx.siteUrl}` };
  await setStatus(ctx.db, user.id, o.taskId, o.occurrenceKey, mode === 'undo' ? 'todo' : 'doing', ctx.now);
  return { text: mode === 'undo' ? `↩️ *${o.title}* (${whenOf(o)}) 을(를) 할 일로 되돌렸어요.` : `◐ *${o.title}* (${whenOf(o)}) 을(를) 진행 중으로 바꿨어요.` };
}

const lectureLine = (l: { title: string; slot: 'pm' | 'eve'; staff: { name: string; added: boolean }[]; off: { name: string }[] }) =>
  `• ${SLOT_INFO[l.slot].label} *${l.title}* · ${l.staff.length ? l.staff.map((p) => `${p.name}${p.added ? '(추가)' : ''}`).join(', ') : '출근 없음'}${l.off.length ? ` _(빠짐: ${l.off.map((p) => p.name).join(', ')})_` : ''}`;

/** 그날 현장 강의 출근 명단 */
async function dayLectures(ctx: SlackCtx, date: string, personId: number | null, personName: string, branch = ''): Promise<Msg> {
  const [d] = await getOnsiteDays(ctx.db, date, date);
  const lectures = (personId ? d.lectures.filter((l) => l.staff.some((p) => p.id === personId)) : d.lectures)
    .filter((l) => !branch || norm(l.title).includes(norm(branch)) || branchKeys(l.title).includes(norm(branch)));
  const head = `🏫 *${formatDateLabel(date)} ${personId ? `${personName} 님 ` : ''}출근 명단*`;
  return {
    text: head.replace(/\*/g, ''),
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: head } },
      { type: 'section', text: { type: 'mrkdwn', text: (lectures.length ? lectures.map(lectureLine).join('\n') : personId ? '출근하는 현장 강의가 없어요.' : '현장 강의가 없어요.').slice(0, 2900) } },
    ],
  };
}

async function lectureList(ctx: SlackCtx, offset: number, personId: number | null = null, personName = '', branch = ''): Promise<Msg> {
  const monday = addDays(weekStartOf(kstDate(ctx.now)), offset * 7);
  const days = (await getOnsiteDays(ctx.db, monday, addDays(monday, 6)))
    .map((d) => ({ ...d, lectures: (personId ? d.lectures.filter((l) => l.staff.some((p) => p.id === personId)) : d.lectures)
      .filter((l) => !branch || norm(l.title).includes(norm(branch)) || branchKeys(l.title).includes(norm(branch))) }))
    .filter((d) => d.lectures.length);
  const week = offset === 1 ? '다음 주' : offset === -1 ? '지난주' : '이번 주';
  const name = personId ? `${week} ${personName} 님 출근` : branch ? `${week} ${branch} 출근` : `${week} 출근`;
  const body = days.length
    ? days.map((d) => `*${formatDateLabel(d.date)}*\n${d.lectures.map(lectureLine).join('\n')}`).join('\n\n')
    : personId ? '출근하는 현장 강의가 없어요.' : '현장 강의가 없어요.';
  return {
    text: `🏫 ${name}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `🏫 *${name}* · ${formatDateLabel(monday)} ~ ${formatDateLabel(addDays(monday, 6))}` } },
      { type: 'section', text: { type: 'mrkdwn', text: body.slice(0, 2900) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '바꾸려면 `/taskbot 수요일 강남 민지 대신 승하` · `/taskbot 이번 주 출근 나 빼 줘` 처럼 써 주세요.' }] },
    ],
  };
}

/** 기간 출근 일정(최대 두 달): 날짜마다 강의와 출근하는 사람 */
async function lectureRange(ctx: SlackCtx, from: string, to: string, personId: number | null, personName: string, branch: string): Promise<Msg> {
  const end = to > addDays(from, 62) ? addDays(from, 62) : to;
  const days = (await getOnsiteDays(ctx.db, from, end))
    .map((d) => ({ ...d, lectures: (personId ? d.lectures.filter((l) => l.staff.some((p) => p.id === personId)) : d.lectures)
      .filter((l) => !branch || norm(l.title).includes(norm(branch)) || branchKeys(l.title).includes(norm(branch))) }))
    .filter((d) => d.lectures.length);
  const who = personId ? `${personName} 님 출근` : branch ? `${branch} 출근` : '출근';
  const n = days.reduce((s, d) => s + d.lectures.length, 0);
  const head = `🏫 *${who}* · ${formatDateLabel(from)} ~ ${formatDateLabel(end)} · ${n}번`;
  if (!days.length) return { text: `${head}\n${personId ? '출근하는 현장 강의가 없어요.' : '현장 강의가 없어요.'}` };
  // 사람 한 명이면 한 줄에 하루씩 짧게, 전체면 날짜마다 강의 줄
  const lines = personId
    ? days.map((d) => `• *${formatDateLabel(d.date)}* ${d.lectures.map((l) => `${SLOT_INFO[l.slot].label} ${l.title}`).join(', ')}`)
    : days.map((d) => `*${formatDateLabel(d.date)}*\n${d.lectures.map(lectureLine).join('\n')}`);
  const sections: string[] = [];
  let cur = '';
  for (const l of lines) {
    if ((cur + '\n' + l).length > 2800) { sections.push(cur); cur = l; } else cur = cur ? `${cur}${personId ? '\n' : '\n\n'}${l}` : l;
  }
  if (cur) sections.push(cur);
  return {
    text: `🏫 ${who} ${formatDateLabel(from)} ~ ${formatDateLabel(end)}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: head } },
      ...sections.slice(0, 40).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } })),
      ...(end < to ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: '두 달까지만 보여 줘요. 기간을 나눠서 물어봐 주세요.' }] }] : []),
    ],
  };
}

/** 지점(강의 이름)을 부르는 말: "강남점"·"강남", 여러 단어면 앞 글자 줄임말("최상위권 러셀 기숙" → "최러기") */
export function branchKeys(title: string): string[] {
  const words = title.trim().split(/\s+/);
  const keys = [norm(title), norm(title).replace(/(지점|점|캠퍼스|센터|관)$/, '')];
  if (words.length >= 2) keys.push(words.map((w) => w[0]).join(''));
  return [...new Set(keys)].filter((k) => k.length >= 2);
}

// ── 현장 출근 바꾸기 ─────────────────────────────────────
/** l 강의 · d 날짜 · u 사람 · k 저장할 변동(null=원래대로) · w 결과(1=출근, 0=빠짐) */
export type OnsiteOp = { l: number; d: string; u: number; k: 'off' | 'on' | null; w: 0 | 1 };
type OpView = { op: OnsiteOp; line: string };

/**
 * "수요일 강남 민지 대신 승하", "이번 주 출근 나 빼 줘", "다음 주 화요일 대치 나 추가"
 * → 바꿀 내용을 보여 주고 [바꾸기]를 누르면 반영(잘못 알아들었을 때를 대비해 한 번 확인)
 */
export async function planOnsite(ctx: SlackCtx, user: User, text0: string, collect?: (ops: OnsiteOp[]) => void): Promise<Msg | null> {
  const today = kstDate(ctx.now);
  let text = text0;
  const offset = /다음\s*주|담주|차주/.test(text) ? 1 : 0;
  const monday = addDays(weekStartOf(today), offset * 7);
  // 기간: "12/31-1/15", "12/31부터 1/15까지", "12/31~15일"
  const rg = text.match(/(\d{1,2})\s*[/.월]\s*(\d{1,2})\s*일?\s*(?:-|~|∼|부터)\s*(?:(\d{1,2})\s*[/.월]\s*)?(\d{1,2})\s*일?(?:\s*까지)?/);
  let range: [string, string] | null = null;
  if (rg) {
    const a = resolveDay(`${rg[1]}/${rg[2]}`, today);
    const b = resolveDay(`${rg[3] ?? rg[1]}/${rg[4]}`, a ?? today);
    if (a && b && b >= a && b <= addDays(a, 62)) { range = [a, b]; text = text.replace(rg[0], ' '); }
  }
  // 날짜를 말하면(1/2, 1월 2일) 그날만, 아니면 이번 주(남은 날) · 다음 주
  const exact = !range && /\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}/.test(text) ? resolveDay(text, today) : null;
  const from = range?.[0] ?? exact ?? (offset ? monday : today);
  const days = await getOnsiteDays(ctx.db, from, range?.[1] ?? exact ?? addDays(monday, 6));
  const members = await listActiveMembers(ctx.db);

  // 지점(강의 이름): "강남점" 이나 "강남" 둘 다. "최러기를 뺀 모든 지점", "대치 빼고 전부"는 그 지점만 빼고
  const titles = [...new Set(days.flatMap((d) => d.lectures.map((l) => l.title)))];
  const keyOf = branchKeys;
  const excluded: string[] = [];
  for (const x of titles) {
    for (const k of keyOf(x)) {
      const m = new RegExp(`${k.split('').map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')}\\s*(?:지점|점)?\\s*(?:을|를|은|는|만)?\\s*(?:뺀|빼고|제외한|제외하고|말고|빼면)`).exec(text);
      if (m) { excluded.push(x); text = text.replace(m[0], ' '); break; }
    }
  }
  const t = norm(text);
  const everywhere = excluded.length > 0 || /모든\s*(?:지점|강의|곳)|전\s*지점|전체\s*지점|전부|다\s*넣어/.test(text);
  let pickedTitles = titles.filter((x) => !excluded.includes(x) && keyOf(x).some((k) => t.includes(k)));
  if (!pickedTitles.length && everywhere) pickedTitles = titles.filter((x) => !excluded.includes(x));
  // 출근 이야기인지 모르겠으면(지점도 출근 말도 없음) 업무 등록으로 넘긴다
  if (!pickedTitles.length && !/출근|현장|강의|수업|근무|지점/.test(text)) return null;
  // 요일 · 날짜
  const wds = [...text.matchAll(/([월화수목금토일])(?:요일)?(?=\s|$|에|,|요일|은|는)/g)].map((m) => '월화수목금토일'.indexOf(m[1]));
  // 오후 · 저녁
  const slot = /저녁|밤/.test(text) ? 'eve' : /오후|낮/.test(text) ? 'pm' : null;

  // 사람: 말한 순서대로("나"도 한 사람)
  const people: { id: number; name: string; at: number }[] = [];
  for (const m of members) {
    const keys = [m.name, ...(m.name.length >= 3 ? [m.name.slice(1)] : [])];
    const at = Math.min(...keys.map((k) => { const i = text.indexOf(k); return i < 0 ? Infinity : i; }));
    if (at !== Infinity && !people.some((p) => p.id === m.id)) people.push({ id: m.id, name: m.name, at });
  }
  const meAt = text.search(/(?:^|\s)(?:나|저|내)(?=\s|$|만|는|를|도|가|랑|와|대신|로)/);
  if ((meAt >= 0 || isMe(text)) && !people.some((p) => p.id === user.id)) people.push({ id: user.id, name: user.name, at: meAt >= 0 ? meAt : 999 });
  people.sort((a, b) => a.at - b.at);

  const swap = /대신|→|->|바꿔|바꾸|교체|에서\s*\S+?\s*(?:으로|로)/.test(text);
  const remove = !swap && /빼|빠질|빠져|빠지|못\s*나|안\s*나|쉴|쉬어|제외/.test(text);
  const add = !swap && !remove && /추가|넣어|나갈|나가|들어가|출근할|갈게|가도/.test(text);
  if (!swap && !remove && !add) return { text: '출근을 어떻게 바꿀지 모르겠어요. `민지 대신 승하`, `나 빼 줘`, `나 추가` 처럼 써 주세요.' };

  let off: typeof people[number] | undefined, on: typeof people[number] | undefined;
  if (swap) {
    if (people.length < 2) return { text: '누구에서 누구로 바꿀지 두 사람을 말해 주세요. 예: `/taskbot 수요일 강남 민지 대신 승하`' };
    // "A 대신 B": A가 빠지고 B가 나온다 / "A에서 B로", "A를 B로": A가 빠진다 / "B가 A 대신": '대신' 바로 앞 사람이 빠진다
    const k = text.search(/대신/);
    if (k >= 0) {
      const before = people.filter((p) => p.at < k);
      off = before[before.length - 1] ?? people[0];
      on = people.find((p) => p.id !== off!.id);
    } else { [off, on] = people; }
  }
  const targets = remove || add ? (people.length ? people : [{ id: user.id, name: user.name, at: 0 }]) : [];

  const views: OpView[] = [];
  const skipped: string[] = [];
  for (const d of days) {
    if (exact && d.date !== exact) continue;
    if (!exact && wds.length && !wds.includes(kstWeekday(d.date))) continue;
    if (!range && !exact && d.date < today) continue;
    for (const l of d.lectures) {
      if (pickedTitles.length && !pickedTitles.includes(l.title)) continue;
      if (slot && l.slot !== slot) continue;
      const where = `${formatDateLabel(d.date)} ${SLOT_INFO[l.slot].label} *${l.title}*`;
      const isIn = (id: number) => l.staff.some((p) => p.id === id);
      const wasAdded = (id: number) => l.staff.some((p) => p.id === id && p.added);
      const wasOff = (id: number) => l.off.some((p) => p.id === id);
      const offOp = (id: number): OnsiteOp => ({ l: l.lectureId, d: d.date, u: id, k: wasAdded(id) ? null : 'off', w: 0 });
      const onOp = (id: number): OnsiteOp => ({ l: l.lectureId, d: d.date, u: id, k: wasOff(id) ? null : 'on', w: 1 });
      if (swap && off && on) {
        if (!isIn(off.id)) continue;
        if (isIn(on.id)) { skipped.push(`${where}: ${on.name} 님은 이미 출근이에요`); continue; }
        views.push({ op: offOp(off.id), line: `${where}: ${off.name} 빠짐` }, { op: onOp(on.id), line: `${where}: ${on.name} 출근` });
      }
      for (const p of targets) {
        if (remove && isIn(p.id)) views.push({ op: offOp(p.id), line: `${where}: ${p.name} 빠짐` });
        // 추가는 지점이나 요일을 말했을 때만(이번 주 모든 강의에 넣지 않게)
        if (add && !isIn(p.id) && (pickedTitles.length || wds.length || exact || range)) views.push({ op: onOp(p.id), line: `${where}: ${p.name} 출근` });
      }
    }
  }
  if (add && !pickedTitles.length && !wds.length && !exact && !range) return { text: '어느 강의에 넣을지 지점이나 요일을 같이 말해 주세요. 예: `/taskbot 목요일 대치 나 추가`' };
  if (!views.length && exact && !days.some((d) => d.lectures.length)) return { text: `${formatDateLabel(exact)}에는 현장 강의가 없어요.` };
  if (!views.length && exact) {
    const here = days.flatMap((d) => d.lectures).map(lectureLine).join('\n');
    return { text: `${formatDateLabel(exact)} 출근에서 바꿀 게 없어요. 그날 출근은 이래요.\n${here}${skipped.length ? `\n${skipped.join('\n')}` : ''}` };
  }
  if (!views.length) {
    return { text: `바꿀 출근을 찾지 못했어요.${skipped.length ? `\n${skipped.join('\n')}` : ''}\n채널 입력창에 \`/taskbot ${offset ? '다음 주' : '이번 주'} 출근\` 을 쓰면 일정을 볼 수 있어요.` };
  }
  // 멤버는 자기 출근이 걸린 변경만(관리자는 모두)
  if (user.role !== 'admin' && !views.every((v) => v.op.u === user.id || (swap && (off?.id === user.id || on?.id === user.id)))) {
    return { text: '다른 사람 출근은 관리자만 바꿀 수 있어요. 내 출근이 걸린 변경만 할 수 있어요.' };
  }
  if (collect) { collect(views.map((v) => v.op)); return null; }
  // 버튼에 담을 수 있는 양(2000자)을 넘으면 말을 담아 두고, 누를 때 다시 계산한다
  let value = JSON.stringify(views.map((v) => v.op));
  if (value.length > 1900) {
    if (text0.length > 900) return { text: '한 번에 바꿀 게 너무 많아요. 기간이나 지점을 좁혀서 말해 주세요.' };
    value = `r:${text0}`;
  }
  const shown = views.length > 25 ? [...views.slice(0, 25).map((v) => `• ${v.line}`), `…외 ${views.length - 25}개`] : views.map((v) => `• ${v.line}`);
  const head = `🏫 *이렇게 바꿀까요?* (${views.length}개${range ? ` · ${formatDateLabel(range[0])} ~ ${formatDateLabel(range[1])}` : ''}${excluded.length ? ` · ${excluded.join(', ')} 제외` : ''})`;
  return {
    text: '출근 바꾸기 확인',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${head}\n${shown.join('\n')}${skipped.length ? `\n_${skipped.slice(0, 5).join(' · ')}_` : ''}`.slice(0, 2900) } },
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: '바꾸기' }, action_id: 'onsite_apply', value },
        { type: 'button', text: { type: 'plain_text', text: '취소' }, action_id: 'onsite_cancel', value: 'x' },
      ] },
    ],
  };
}

/** [바꾸기]를 눌렀을 때 */
export async function applyOnsite(ctx: SlackCtx, slackUser: string, value: string): Promise<Msg> {
  const user = await findUserBySlack(ctx.db, slackUser) as User | null;
  if (!user) return { text: NOT_LINKED_TEXT };
  let ops: OnsiteOp[] = [];
  if (value.startsWith('r:')) await planOnsite(ctx, user, value.slice(2), (o) => { ops = o; });
  else ops = JSON.parse(value) as OnsiteOp[];
  if (!ops.length) return { text: '바꿀 출근이 없어요. 이미 반영됐을 수 있어요.' };
  if (user.role !== 'admin' && !ops.some((o) => o.u === user.id)) return { text: '다른 사람 출근은 관리자만 바꿀 수 있어요.' };
  const members = await listActiveMembers(ctx.db);
  const nameOf = (id: number) => members.find((m) => m.id === id)?.name ?? '?';
  const lines: string[] = [];
  for (const op of ops) {
    try {
      await setChange(ctx.db, user.id, { lectureId: op.l, date: op.d, userId: op.u, kind: op.k, note: 'Slack' }, ctx.now);
      lines.push(`✅ ${formatDateLabel(op.d)} ${nameOf(op.u)} ${op.w ? '출근' : '빠짐'}`);
    } catch (e) {
      lines.push(`⚠️ ${formatDateLabel(op.d)} ${nameOf(op.u)}: ${e instanceof Error ? e.message : '못 바꿨어요'}`);
    }
  }
  return { text: `🏫 출근을 바꿨어요 · <@${slackUser}>\n${lines.join('\n')}` };
}

// ── 업무 담당 바꾸기 ─────────────────────────────────────
/** t 업무 · o 빠질 사람 · n 들어갈 사람 */
export type AssignOp = { t: number; o: number | null; n: number | null };

/**
 * "1/2 업무에서 이현은 빼 줘", "검수 민지 대신 승하", "금요일 회의 준비에 나 추가"
 * → 바뀔 내용을 보여 주고 [바꾸기]를 누르면 반영(관리자는 바로, 멤버는 수정 요청)
 */
export async function planAssign(ctx: SlackCtx, user: User, text: string): Promise<Msg | null> {
  const today = kstDate(ctx.now);
  const members = await listActiveMembers(ctx.db);
  const date = /[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}/.test(text) ? resolveDay(text, today) : null;
  const monday = weekStartOf(today);
  const occs: Occurrence[] = date
    ? await getTodayOccurrences(ctx.db, date)
    : [...await getTodayOccurrences(ctx.db, today), ...Object.values(await getWeekView(ctx.db, monday)).flat(), ...await getWeekGoals(ctx.db, monday), ...await getPastOccurrences(ctx.db, today)];
  const byTask = new Map<number, Occurrence>();
  for (const o of occs) if (!byTask.has(o.taskId)) byTask.set(o.taskId, o);

  // 사람(말한 순서), "나"도
  const people: { id: number; name: string; at: number }[] = [];
  for (const m of members) {
    const keys = [m.name, ...(m.name.length >= 3 ? [m.name.slice(1)] : [])];
    const at = Math.min(...keys.map((k) => { const i = text.indexOf(k); return i < 0 ? Infinity : i; }));
    if (at !== Infinity) people.push({ id: m.id, name: m.name, at });
  }
  const meAt = text.search(/(?:^|\s)(?:나|저|내)(?=\s|$|만|는|를|도|가|랑|와|대신|로)/);
  if (meAt >= 0 && !people.some((p) => p.id === user.id)) people.push({ id: user.id, name: user.name, at: meAt });
  people.sort((a, b) => a.at - b.at);
  if (!people.length) return null;

  const swap = /대신|→|->|바꿔|바꾸|교체/.test(text) && people.length >= 2;
  const remove = !swap && /빼|빠지|빠져|제외|없애/.test(text);
  const add = !swap && !remove && /추가|넣어|넣기|포함/.test(text);
  if (!swap && !remove && !add) return null;
  let off: typeof people[number] | undefined, on: typeof people[number] | undefined;
  if (swap) {
    const k = text.search(/대신/);
    if (k >= 0) { const before = people.filter((p) => p.at < k); off = before[before.length - 1] ?? people[0]; on = people.find((p) => p.id !== off!.id); }
    else [off, on] = people;
  }

  // 업무 이름 단어로 좁히기(말에 업무 이름이 들어 있으면)
  const stop = /^(?:업무|할일|일|담당|에서|에|을|를|은|는|이|가|좀|줘|주세요|빼|빼줘|추가|추가해|넣어|넣어줘|대신|바꿔|바꿔줘|교체|오늘|내일|이번|다음|주|요일|나|저|내)$/;
  const words = text.replace(/\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}\s*일?|[월화수목금토일]요일/g, ' ')
    .split(/\s+/).map((w) => w.replace(/(?:에서|에게|한테|에|을|를|은|는|이|가|도|만)$/, ''))
    .filter((w) => w.length >= 2 && !stop.test(w) && !people.some((p) => p.name.includes(w) || w.includes(p.name.slice(1))));
  const defs = new Map((await listTaskDefinitions(ctx.db)).map((d) => [d.id, d]));
  type Cand = { taskId: number; title: string; when: string };
  let cands: Cand[] = [...byTask.values()].map((o) => ({ taskId: o.taskId, title: o.title, when: whenOf(o) }));
  const hit = (title: string) => words.some((w) => norm(title).includes(norm(w)));
  let named = cands.filter((o) => hit(o.title));
  // 날짜 없이 업무 이름만 말했으면 이번 주 밖의 업무에서도 찾는다
  if (!named.length && !date && words.length) {
    named = [...defs.values()].filter((d) => hit(d.title))
      .map((d) => ({ taskId: d.id, title: d.title, when: d.repeat !== 'none' ? '반복' : formatDateLabel(d.dueDate ?? d.startDate) }));
  }
  if (named.length) cands = named;

  const ops: { op: AssignOp; line: string }[] = [];
  for (const o of cands) {
    const d = defs.get(o.taskId);
    if (!d) continue;
    const has = (id: number) => d.assigneeIds.includes(id) || (d.parts ?? []).some((p) => p.assigneeId === id);
    const rep = d.repeat !== 'none' ? ' _(반복 업무: 모든 날에 적용)_' : '';
    const label = `*${o.title}* (${o.when})`;
    if (swap && off && on && has(off.id) && !has(on.id)) ops.push({ op: { t: d.id, o: off.id, n: on.id }, line: `${label}: ${off.name} → ${on.name}${rep}` });
    if (remove) for (const p of people) if (has(p.id)) ops.push({ op: { t: d.id, o: p.id, n: null }, line: `${label}: ${p.name} 빠짐${rep}` });
    if (add && (named.length || date)) for (const p of people) if (!has(p.id)) ops.push({ op: { t: d.id, o: null, n: p.id }, line: `${label}: ${p.name} 추가${rep}` });
  }
  if (add && !named.length && !date) return { text: '어느 업무에 넣을지 업무 이름이나 날짜를 같이 말해 주세요. 예: `금요일 회의 준비에 나 추가`' };
  if (!ops.length) {
    const who = (swap ? off?.name : people.map((p) => p.name).join(', ')) ?? '';
    return { text: `${date ? `${formatDateLabel(date)} ` : ''}업무 중에 ${remove || swap ? `${who} 님이 맡은` : '바꿀'} 업무를 찾지 못했어요.` };
  }
  const value = JSON.stringify(ops.map((x) => x.op));
  if (value.length > 1900) return { text: '한 번에 바꿀 업무가 너무 많아요. 업무 이름이나 날짜를 좁혀서 말해 주세요.' };
  return {
    text: '담당 바꾸기 확인',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `👥 *이렇게 바꿀까요?*\n${ops.map((x) => `• ${x.line}`).join('\n')}${user.role !== 'admin' ? '\n_관리자가 승인하면 반영돼요._' : ''}`.slice(0, 2900) } },
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: user.role === 'admin' ? '바꾸기' : '요청 보내기' }, action_id: 'assign_apply', value },
        { type: 'button', text: { type: 'plain_text', text: '취소' }, action_id: 'onsite_cancel', value: 'x' },
      ] },
    ],
  };
}

/** [바꾸기]: 관리자는 바로 고치고, 멤버는 업무 수정 요청으로 */
export async function applyAssign(ctx: SlackCtx, slackUser: string, value: string, after: (taskId: number, before: Set<number>, actor: number, def: TaskDefinition) => Promise<void>): Promise<Msg> {
  const user = await findUserBySlack(ctx.db, slackUser) as User | null;
  if (!user) return { text: NOT_LINKED_TEXT };
  const ops = JSON.parse(value) as AssignOp[];
  const defs = new Map((await listTaskDefinitions(ctx.db)).map((d) => [d.id, d]));
  const members = await listActiveMembers(ctx.db);
  const nameOf = (id: number | null) => (id ? members.find((m) => m.id === id)?.name ?? '?' : '');
  const lines: string[] = [];
  for (const t of [...new Set(ops.map((o) => o.t))]) {
    const d = defs.get(t);
    if (!d) { lines.push('⚠️ 지워진 업무가 있어요'); continue; }
    let ids = [...d.assigneeIds];
    let parts = (d.parts ?? []).map((p) => ({ ...p }));
    for (const op of ops.filter((o) => o.t === t)) {
      if (op.o) { ids = ids.filter((x) => x !== op.o); parts = parts.map((p) => (p.assigneeId === op.o ? { ...p, assigneeId: op.n } : p)); }
      if (op.n && !ids.includes(op.n) && !(op.o && (d.parts ?? []).some((p) => p.assigneeId === op.o) && !d.assigneeIds.includes(op.o))) ids.push(op.n);
    }
    const { id: _id, ...rest } = d;
    void _id;
    const input = { ...rest, assigneeIds: ids, parts };
    const what = ops.filter((o) => o.t === t).map((o) => (o.o && o.n ? `${nameOf(o.o)} → ${nameOf(o.n)}` : o.o ? `${nameOf(o.o)} 빠짐` : `${nameOf(o.n)} 추가`)).join(', ');
    try {
      if (user.role !== 'admin') {
        await createRequest(ctx.db, user.id, input, ctx.now, t);
        lines.push(`📝 *${d.title}*: ${what} (수정 요청을 보냈어요)`);
      } else {
        const before = new Set([...d.assigneeIds, ...(d.parts ?? []).flatMap((p) => (p.assigneeId ? [p.assigneeId] : []))]);
        await updateTask(ctx.db, t, input);
        await after(t, before, user.id, d);
        lines.push(`✅ *${d.title}*: ${what}`);
      }
    } catch (e) { lines.push(`⚠️ *${d.title}*: ${e instanceof Error ? e.message : '못 바꿨어요'}`); }
  }
  return { text: `👥 담당을 바꿨어요 · <@${slackUser}>\n${lines.join('\n')}` };
}


// ── 업무 하나 묻기 · 날짜 옮기기 · 넘기기 ──────────────────────
type Def = Awaited<ReturnType<typeof listTaskDefinitions>>[number];
const REPEAT_LABEL: Record<string, string> = { daily: '매일', weekdays: '평일마다', weekly_days: '매주', weekly: '매주' };

/** 이름에 query 가 들어간 업무(완전히 같은 이름을 먼저) */
async function findDefs(ctx: SlackCtx, query: string): Promise<Def[]> {
  const n = norm(query);
  const defs = (await listTaskDefinitions(ctx.db)).filter((d) => norm(d.title).includes(n));
  return defs.sort((a, b) => Number(norm(b.title) === n) - Number(norm(a.title) === n));
}

/** 가까운 회차의 상태(오늘·이번 주·지난 업무에서) */
async function nearOccurrences(ctx: SlackCtx): Promise<Map<number, Occurrence>> {
  const today = kstDate(ctx.now);
  const monday = weekStartOf(today);
  const occs = [...await getTodayOccurrences(ctx.db, today), ...await getPastOccurrences(ctx.db, today),
    ...Object.values(await getWeekView(ctx.db, monday)).flat(), ...await getWeekGoals(ctx.db, monday)];
  const m = new Map<number, Occurrence>();
  for (const o of occs) if (!m.has(o.taskId)) m.set(o.taskId, o);
  return m;
}

function whenText(d: Def): string {
  if (d.repeat !== 'none') {
    const days = d.weekdays?.length ? ` ${d.weekdays.map((w) => '월화수목금토일'[w]).join('·')}` : '';
    return `${REPEAT_LABEL[d.repeat] ?? '반복'}${d.repeat === 'weekly_days' || d.repeat === 'weekly' ? days : ''}${d.endDate ? ` (~${formatDateLabel(d.endDate)})` : ''}`;
  }
  if (d.kind === 'weekly') return `${formatDateLabel(d.startDate)} ~ ${d.dueDate ? `${formatDateLabel(d.dueDate)} 마감` : '기간 업무'}`;
  return formatDateLabel(d.startDate);
}

export async function taskInfo(ctx: SlackCtx, query: string): Promise<Msg> {
  const defs = (await findDefs(ctx, query)).slice(0, 5);
  if (!defs.length) return { text: `'${query}' 이(가) 들어간 업무를 못 찾았어요. 업무 이름의 한 단어로 물어봐 주세요. 예: \`검수 누가 해?\`` };
  const members = await listActiveMembers(ctx.db);
  const nameOf = (id: number | null) => members.find((m) => m.id === id)?.name ?? '?';
  const near = await nearOccurrences(ctx);
  const st = (s?: string) => (s === 'done' ? '✅ 완료' : s === 'doing' ? '🔄 진행 중' : '⬜ 아직 안 함');
  const body = defs.map((d) => {
    const o = near.get(d.id);
    const who = d.assigneeIds.length ? d.assigneeIds.map(nameOf).join(', ') : d.parts.length ? '파트별' : '담당 없음';
    const lines = [`▪️  *${d.title.replace(/[<>&]/g, '')}*`, `        🗓️ ${whenText(d)}   👤 ${who}${o ? `   ${st(o.status)}` : ''}`];
    if (o && o.parts.length) {
      const done = o.parts.filter((p) => p.status === 'done').length;
      lines.push(`        파트 ${done}/${o.parts.length} 끝남 · ${o.parts.map((p) => `${p.status === 'done' ? '✅' : '⬜'} ${p.title}${p.assignee ? `(${p.assignee.name})` : ''}`).join('  ')}`);
    }
    return lines.join('\n');
  }).join('\n\n');
  return {
    text: `🔎 '${query}' 업무`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `🔎 *'${query.replace(/[<>&]/g, '')}' 업무 ${defs.length}개*` } },
      { type: 'section', text: { type: 'mrkdwn', text: body.slice(0, 2900) } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '바꾸려면 `/taskbot 검수 금요일로 미뤄 줘` · `/taskbot 검수 민지한테 넘겨 줘` · `/taskbot 수정 검수`' }] },
    ],
  };
}

/** 하나로 좁히기: 여럿이면 이름을 더 말해 달라고 */
async function pickOne(ctx: SlackCtx, query: string): Promise<Def | Msg> {
  const defs = await findDefs(ctx, query);
  if (!defs.length) return { text: `'${query}' 이(가) 들어간 업무를 못 찾았어요.` };
  if (defs.length > 1 && norm(defs[0].title) !== norm(query)) {
    return { text: `'${query}' 이(가) 들어간 업무가 ${defs.length}개예요. 이름을 더 정확히 말해 주세요.\n${defs.slice(0, 8).map((d) => `• ${d.title.replace(/[<>&]/g, '')} (${whenText(d)})`).join('\n')}` };
  }
  return defs[0];
}

const confirmMsg = (head: string, lines: string[], action: string, value: string, admin: boolean): Msg => ({
  text: head,
  blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: `${head}\n${lines.join('\n')}${admin ? '' : '\n_관리자가 승인하면 반영돼요._'}`.slice(0, 2900) } },
    { type: 'actions', elements: [
      { type: 'button', style: 'primary', text: { type: 'plain_text', text: admin ? '바꾸기' : '요청 보내기' }, action_id: action, value },
      { type: 'button', text: { type: 'plain_text', text: '취소' }, action_id: 'onsite_cancel', value: 'x' },
    ] },
  ],
});

/** 새 날짜: 기간 업무는 마감, 날짜 업무는 그날. 반복 업무는 사이트에서 */
export async function planMove(ctx: SlackCtx, user: User, query: string, when: string): Promise<Msg> {
  const d = await pickOne(ctx, query);
  if ('text' in d && !('id' in d)) return d as Msg;
  const def = d as Def;
  if (def.repeat !== 'none') return { text: `*${def.title}* 은(는) 반복 업무라 여기서는 날짜를 못 옮겨요. \`/taskbot 수정 ${def.title}\` 로 고쳐 주세요.` };
  const today = kstDate(ctx.now);
  const base = def.kind === 'weekly' ? def.dueDate ?? def.startDate : def.startDate;
  const target = /^[+-]\d+$/.test(when) ? addDays(base, Number(when)) : resolveDay(when, today);
  if (!target) return { text: `'${when}' 이 언제인지 모르겠어요. \`금요일로\`, \`12/30으로\`, \`하루\` 처럼 말해 주세요.` };
  const what = def.kind === 'weekly' ? '마감' : '날짜';
  return confirmMsg(`🗓️ *이렇게 옮길까요?*`, [`• *${def.title.replace(/[<>&]/g, '')}* ${what}: ${formatDateLabel(base)} → *${formatDateLabel(target)}*`],
    'move_apply', JSON.stringify({ t: def.id, d: target }), user.role === 'admin');
}

export async function applyMove(ctx: SlackCtx, slackUser: string, value: string, after: (taskId: number, def: TaskDefinition, actor: number) => Promise<void>): Promise<Msg> {
  const user = await findUserBySlack(ctx.db, slackUser) as User | null;
  if (!user) return { text: NOT_LINKED_TEXT };
  const { t, d } = JSON.parse(value) as { t: number; d: string };
  const def = (await listTaskDefinitions(ctx.db)).find((x) => x.id === t);
  if (!def) return { text: '⚠️ 지워진 업무예요.' };
  const { id: _id, ...rest } = def;
  void _id;
  const input = def.kind === 'weekly'
    ? { ...rest, dueDate: d, startDate: d < def.startDate ? d : def.startDate }
    : { ...rest, startDate: d };
  try {
    if (user.role !== 'admin') {
      await createRequest(ctx.db, user.id, input, ctx.now, t);
      return { text: `📝 *${def.title}* 을(를) ${formatDateLabel(d)}(으)로 옮기는 요청을 보냈어요 · <@${slackUser}>` };
    }
    await updateTask(ctx.db, t, input);
    await after(t, def, user.id);
    return { text: `✅ *${def.title}* 을(를) *${formatDateLabel(d)}* (으)로 옮겼어요 · <@${slackUser}>` };
  } catch (e) { return { text: `⚠️ ${e instanceof Error ? e.message : '못 옮겼어요'}` }; }
}

/** "검수 민지한테 넘겨 줘": 내가 맡았으면 나 → 민지, 담당이 한 명이면 그 사람 → 민지, 아니면 민지 추가 */
export async function planHandoff(ctx: SlackCtx, user: User, query: string, to: string): Promise<Msg | null> {
  const members = await listActiveMembers(ctx.db);
  const p = findMember(members, to);
  if (!p) return { text: `'${to}' 님을 팀원에서 못 찾았어요.` };
  const defs = await findDefs(ctx, query);
  if (!defs.length) return null; // 없는 업무면 새 업무 등록으로
  const d = await pickOne(ctx, query);
  if (!('id' in d)) return d as Msg;
  const def = d as Def;
  const all = [...new Set([...def.assigneeIds, ...def.parts.flatMap((x) => (x.assigneeId ? [x.assigneeId] : []))])];
  if (all.includes(p.id) && all.length === 1) return { text: `*${def.title}* 은(는) 이미 ${p.name} 님 담당이에요.` };
  const from = all.includes(user.id) ? user.id : all.length === 1 ? all[0] : null;
  const fromName = members.find((m) => m.id === from)?.name ?? '';
  const op: AssignOp = { t: def.id, o: from, n: p.id };
  const line = from ? `• *${def.title.replace(/[<>&]/g, '')}*: ${fromName} → ${p.name}` : `• *${def.title.replace(/[<>&]/g, '')}*: ${p.name} 추가`;
  return confirmMsg('👥 *이렇게 넘길까요?*', [line + (def.repeat !== 'none' ? ' _(반복 업무: 모든 날에 적용)_' : '')], 'assign_apply', JSON.stringify([op]), user.role === 'admin');
}

// ── 매주 목요일: 이번 주(목~수) 현장 강의 출근 ───────────────────
/** 목요일부터 다음 주 수요일까지 출근 명단. 강의가 없는 날도 '없음'으로 보여 준다 */
export async function weeklyOnsiteMessage(ctx: SlackCtx, from: string, opt: { changesOnly?: boolean; label?: string } = {}): Promise<{ count: number; msg: Msg }> {
  const to = addDays(from, 6);
  const days = await getOnsiteDays(ctx.db, from, to);
  const count = days.reduce((s, d) => s + d.lectures.length, 0);
  const label = opt.label ?? '이번 주';
  const head = `${opt.changesOnly ? '🚩' : '🏫'} *${label} ${opt.changesOnly ? '출근 변경사항' : '출근'}* · ${formatDateLabel(from)} ~ ${formatDateLabel(to)}`;
  // 원래 일정에서 추가된 사람은 굵게, 아래 '바뀐 출근'에 추가·빠짐·교체를 따로 적는다
  const slot = (x: 'pm' | 'eve') => `\`${SLOT_INFO[x].label}\``;
  const place = (t: string) => t.trim().replace(/점$/, ''); // "강남점" → "강남"
  const changes: string[] = [];
  const lines = days.map((d) => {
    if (!d.lectures.length) return `*${formatDateLabel(d.date)}* 현장 강의 없음`;
    return `*${formatDateLabel(d.date)}*\n${d.lectures.map((l) => {
      // 사유가 있으면 이름 뒤 괄호로. 교체는 빠진 사람 쪽에만('대신 들어간 사람'에 같은 사유가 붙지 않게), 슬랙에서 바꾼 표시는 사유가 아니라 뺀다
      const reason = (n?: string | null) => (n?.trim() && n.trim().toLowerCase() !== 'slack' ? n.trim() : '');
      const why = (p: { name: string; note?: string | null }, show = true) => (show && reason(p.note) ? `${p.name}(${reason(p.note)})` : p.name);
      const added = l.staff.filter((p) => p.added).map((p) => why(p, !l.off.length));
      const off = l.off.map((p) => why(p));
      const where = `${formatDateLabel(d.date)} ${slot(l.slot)} ${place(l.title)}`;
      if (added.length && off.length) changes.push(`• ${where}: ${off.join(', ')} → *${added.join(', ')}*`);
      else if (added.length) changes.push(`• ${where}: *${added.join(', ')}* 추가`);
      else if (off.length) changes.push(`• ${where}: ${off.join(', ')} 빠짐`);
      const staff = l.staff.length ? l.staff.map((p) => (p.added ? `*${p.name}*` : p.name)).join(', ') : '출근 없음';
      return `• ${slot(l.slot)} ${place(l.title)} | ${staff}`;
    }).join('\n')}`;
  });
  const sec = (t: string) => ({ type: 'section', text: { type: 'mrkdwn', text: t.slice(0, 2900) } });
  if (opt.changesOnly) {
    return { count, msg: { text: `🚩 ${label} 출근 변경사항`, blocks: [sec(head), sec(changes.length ? changes.join('\n') : '출근 변경사항이 없어요. 원래 일정대로예요.')] } };
  }
  // 명단은 날마다 따로(긴 글이 슬랙에서 접히지 않게), 맨 아래 출근 변경사항
  return {
    count,
    msg: {
      text: `🏫 ${label} 출근 ${formatDateLabel(from)} ~ ${formatDateLabel(to)}`,
      blocks: [
        sec(head),
        ...lines.map(sec),
        ...(changes.length ? [sec(`*🚩 출근 변경사항*\n${changes.join('\n')}`)] : []),
      ].slice(0, 50),
    },
  };
}

/** 목요일이면 행정업무 채널에 이번 주(목~수) 출근을 올린다. 올렸으면 true */
/** 매주 목요일 아침 9시: 그날(목)부터 수요일까지 출근을 올린다. 목요일이 아니면 안 올림 */
export async function sendWeeklyOnsite(ctx: SlackCtx, channel: string, force = false): Promise<boolean> {
  const today = kstDate(ctx.now);
  if (!force && kstWeekday(today) !== 3) return false;
  const { msg } = await weeklyOnsiteMessage(ctx, today, { label: '이번 주' });
  const r = await ctx.slack.call('chat.postMessage', { channel, ...msg });
  if (!r.ok) console.error(`[slack weekly onsite] 못 올렸어요: ${r.error}${r.error === 'not_in_channel' || r.error === 'channel_not_found' ? ' · 봇을 그 채널에 초대해 주세요' : ''}`);
  await dmWeeklyOnsite(ctx, msg);
  return !!r.ok;
}

/** 같은 글을 슬랙을 연결한 팀원 모두에게 DM으로(한 사람이 실패해도 다음 사람은 보낸다) */
async function dmWeeklyOnsite(ctx: SlackCtx, msg: Msg): Promise<number> {
  const people = await ctx.db.select({ slack: users.slackUserId }).from(users).where(and(isNotNull(users.slackUserId), eq(users.status, 'active')));
  let sent = 0;
  const failed: string[] = [];
  for (const p of people) {
    try {
      const r = await ctx.slack.call('chat.postMessage', { channel: p.slack!, ...msg });
      if (r.ok) sent += 1; else failed.push(String(r.error));
    } catch (e) { failed.push(e instanceof Error ? e.message : String(e)); }
  }
  console.log(`[slack weekly onsite] DM 연결 ${people.length}명 · 보냄 ${sent}명${failed.length ? ` · 실패: ${failed.join(', ')}` : ''}`);
  return sent;
}

/** 다음 출근: 오늘부터 두 달 안에서 가까운 세 번 */
async function nextOnsite(ctx: SlackCtx, personId: number, name: string): Promise<Msg> {
  const today = kstDate(ctx.now);
  const days = await getOnsiteDays(ctx.db, today, addDays(today, 60));
  const hits = days.flatMap((d) => d.lectures.filter((l) => l.staff.some((p) => p.id === personId)).map((l) => ({ date: d.date, l })));
  if (!hits.length) return { text: `🏫 *${name}* 님은 두 달 안에 잡힌 현장 강의 출근이 없어요.` };
  const lines = hits.slice(0, 3).map(({ date, l }, i) => `${i === 0 ? '👉' : '•'} *${formatDateLabel(date)}*${date === today ? ' · 오늘' : ''} \`${SLOT_INFO[l.slot].label}\` ${l.title.trim().replace(/점$/, '')}${l.staff.find((p) => p.id === personId)?.added ? ' _(추가)_' : ''}`);
  return { text: `🏫 ${name} 님 다음 출근`, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `🏫 *${name} 님 다음 출근*\n${lines.join('\n')}` } }] };
}
