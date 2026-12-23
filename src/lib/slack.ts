// 슬랙 연동에서 쓰는 순수 함수: 서명 확인, 등록 창(모달)과 메시지 모양, 입력값 읽기.
// DB·네트워크를 쓰지 않아 테스트하기 쉽다.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { formatDateLabel } from './time';
import type { TaskInput } from './tasks';

/** 슬랙이 보낸 요청인지 확인(서명 비밀값으로 만든 HMAC, 5분 넘은 요청은 거절) */
export function verifySlackSignature(secret: string, timestamp: string | null, body: string, signature: string | null, now: Date): boolean {
  if (!secret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now.getTime() / 1000 - ts) > 60 * 5) return false;
  const mine = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  const a = Buffer.from(mine), b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `/task 글자` 를 무엇을 하라는 건지로 */
export type SlackCommand =
  | { kind: 'link'; code: string }
  | { kind: 'unlink' }
  | { kind: 'help' }
  | { kind: 'create'; title: string };

export function parseCommand(text: string): SlackCommand {
  const t = text.trim();
  const link = t.match(/^(?:연결|link)\s+(\d{6})$/i);
  if (link) return { kind: 'link', code: link[1] };
  if (/^(?:연결|link)$/i.test(t)) return { kind: 'help' };
  if (/^(?:해제|unlink)$/i.test(t)) return { kind: 'unlink' };
  if (/^(?:도움말|help|\?)$/i.test(t)) return { kind: 'help' };
  return { kind: 'create', title: t };
}

export const HELP_TEXT = [
  '*Team Task 슬랙 명령어*',
  '• `/task 할 일` : 업무 등록 창을 열어요(담당자·날짜 고르기)',
  '• `/task 연결 123456` : Team Task 설정 → 슬랙 연결에서 받은 코드로 계정 연결',
  '• `/task 해제` : 슬랙 연결 끊기',
  '관리자가 등록하면 바로 업무가 되고, 멤버가 등록하면 관리자 승인을 기다리는 요청이 돼요.',
].join('\n');

/** parts: 창에 보이는 파트 줄 수(파트 추가·빼기 버튼으로 바뀐다) */
export type ModalMeta = { channel: string; asRequest: boolean; parts?: number };
export const MAX_PARTS = 10;

/** 업무 등록 창. 제목은 명령어 뒤에 쓴 글자로 채운다 */
export function buildTaskModal(opts: {
  title: string; today: string; members: { id: number; name: string }[]; me: number | null; meta: ModalMeta;
}) {
  const options = opts.members.slice(0, 100).map((m) => ({ text: { type: 'plain_text', text: m.name.slice(0, 75) }, value: String(m.id) }));
  const mine = options.find((o) => o.value === String(opts.me));
  return {
    type: 'modal',
    callback_id: 'task_create',
    private_metadata: JSON.stringify(opts.meta),
    title: { type: 'plain_text', text: opts.meta.asRequest ? '업무 요청' : '업무 등록' },
    submit: { type: 'plain_text', text: opts.meta.asRequest ? '요청 보내기' : '등록' },
    close: { type: 'plain_text', text: '취소' },
    blocks: [
      ...(opts.meta.asRequest ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: '관리자가 승인하면 업무에 추가돼요.' }] }] : []),
      {
        type: 'input', block_id: 'title', label: { type: 'plain_text', text: '할 일' },
        element: { type: 'plain_text_input', action_id: 'v', max_length: 100, ...(opts.title ? { initial_value: opts.title.slice(0, 100) } : {}) },
      },
      {
        type: 'input', block_id: 'who', optional: true, label: { type: 'plain_text', text: '담당' },
        element: { type: 'multi_static_select', action_id: 'v', placeholder: { type: 'plain_text', text: '담당자 고르기' }, options, ...(mine ? { initial_options: [mine] } : {}) },
      },
      {
        type: 'input', block_id: 'kind', label: { type: 'plain_text', text: '종류' },
        element: {
          type: 'radio_buttons', action_id: 'v',
          options: [
            { text: { type: 'plain_text', text: '날짜 업무 (그날 하는 일)' }, value: 'dated' },
            { text: { type: 'plain_text', text: '기간 업무 (마감일까지)' }, value: 'weekly' },
          ],
          initial_option: { text: { type: 'plain_text', text: '날짜 업무 (그날 하는 일)' }, value: 'dated' },
        },
      },
      {
        type: 'input', block_id: 'date', label: { type: 'plain_text', text: '날짜 (기간 업무는 시작일)' },
        element: { type: 'datepicker', action_id: 'v', initial_date: opts.today },
      },
      {
        type: 'input', block_id: 'due', optional: true, label: { type: 'plain_text', text: '마감일 (기간 업무만)' },
        element: { type: 'datepicker', action_id: 'v' },
      },
      {
        type: 'input', block_id: 'desc', optional: true, label: { type: 'plain_text', text: '설명' },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: 2000 },
      },
      // 파트: 나눠서 맡기기. 파트마다 이름과 담당 한 사람
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '*파트* (선택) · 일을 나눠서 맡길 때 파트마다 담당을 정해요. 파트가 있으면 파트를 다 끝내야 업무가 완료돼요.' }] },
      ...Array.from({ length: Math.min(opts.meta.parts ?? 0, MAX_PARTS) }, (_, i) => [
        {
          type: 'input', block_id: `part${i}`, optional: true, label: { type: 'plain_text', text: `파트 ${i + 1}` },
          element: { type: 'plain_text_input', action_id: 'v', max_length: 100, placeholder: { type: 'plain_text', text: '예: 교육청 DB' } },
        },
        {
          type: 'input', block_id: `partwho${i}`, optional: true, label: { type: 'plain_text', text: `파트 ${i + 1} 담당` },
          element: { type: 'static_select', action_id: 'v', placeholder: { type: 'plain_text', text: '담당 고르기' }, options },
        },
      ]).flat(),
      {
        type: 'actions', block_id: 'parts_ctl',
        elements: [
          ...((opts.meta.parts ?? 0) < MAX_PARTS ? [{ type: 'button', action_id: 'add_part', text: { type: 'plain_text', text: '+ 파트 추가' } }] : []),
          ...((opts.meta.parts ?? 0) > 0 ? [{ type: 'button', action_id: 'remove_part', text: { type: 'plain_text', text: '− 마지막 파트 빼기' } }] : []),
        ],
      },
    ],
  };
}

type ViewState = Record<string, Record<string, {
  value?: string | null; selected_date?: string | null; selected_option?: { value: string } | null; selected_options?: { value: string }[];
}>>;

/** 등록 창에서 받은 값을 업무 입력으로. 잘못된 칸은 errors로(슬랙이 그 칸 아래에 보여 준다) */
export function readTaskModal(state: ViewState): { input: TaskInput } | { errors: Record<string, string> } {
  const v = (b: string) => state[b]?.v;
  const title = (v('title')?.value ?? '').trim();
  const kind = v('kind')?.selected_option?.value === 'weekly' ? 'weekly' : 'dated';
  const date = v('date')?.selected_date ?? '';
  const due = v('due')?.selected_date ?? null;
  const errors: Record<string, string> = {};
  if (!title) errors.title = '할 일을 적어 주세요';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) errors.date = '날짜를 골라 주세요';
  if (kind === 'weekly' && due && date && due < date) errors.due = '마감일이 시작일보다 빨라요';
  if (kind === 'dated' && due) errors.due = '마감일은 기간 업무에만 써요. 비우거나 기간 업무로 바꿔 주세요';
  if (Object.keys(errors).length) return { errors };
  const assigneeIds = (v('who')?.selected_options ?? []).map((o) => Number(o.value)).filter((n) => Number.isInteger(n));
  // 파트: 이름을 적은 줄만(담당은 없어도 된다)
  const parts = Array.from({ length: MAX_PARTS }, (_, i) => ({
    title: (v(`part${i}`)?.value ?? '').trim(),
    who: Number(v(`partwho${i}`)?.selected_option?.value),
  })).filter((x) => x.title).map((x) => ({ title: x.title, assigneeId: Number.isInteger(x.who) ? x.who : null }));
  const description = (v('desc')?.value ?? '').trim() || null;
  return {
    input: {
      title, description, kind, repeat: 'none', weekdays: [], startDate: date, endDate: null,
      dueDate: kind === 'weekly' ? due : null, assigneeIds, ...(parts.length ? { parts } : {}),
    },
  };
}

/** 언제까지인지 한 줄: 날짜 업무는 그날, 기간 업무는 ~마감일 */
export function whenLabel(input: Pick<TaskInput, 'kind' | 'startDate' | 'dueDate'>): string {
  if (input.kind === 'weekly') return input.dueDate ? `${formatDateLabel(input.startDate)} ~ ${formatDateLabel(input.dueDate)}` : `${formatDateLabel(input.startDate)}부터`;
  return formatDateLabel(input.startDate);
}

/** 봇이 채널에 올리는 업무 메시지. done이면 완료 표시와 되돌리기 버튼 */
export function buildTaskMessage(opts: {
  taskId: number; title: string; when: string; assignees: string[]; createdBy: string; siteUrl: string;
  done?: { by: string; at: string } | null; hasParts?: boolean;
  /** 파트 목록(이름 · 담당 · 끝냈는지) */
  parts?: { title: string; assignee: string | null; done: boolean }[];
}) {
  const who = opts.assignees.length ? opts.assignees.join(', ') : '담당 없음';
  const head = opts.done ? `✅ ~${esc(opts.title)}~` : `📌 *${esc(opts.title)}*`;
  const actions = opts.hasParts
    ? [{ type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }]
    : opts.done
      ? [{ type: 'button', text: { type: 'plain_text', text: '되돌리기' }, action_id: 'task_undo', value: String(opts.taskId) },
        { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }]
      : [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: '완료' }, action_id: 'task_done', value: String(opts.taskId) },
        { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }];
  return {
    text: `${opts.done ? '✅' : '📌'} ${opts.title}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${head}\n담당 ${esc(who)} · ${opts.when}` } },
      ...(opts.parts?.length ? [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: opts.parts.map((x) => `${x.done ? '✅' : '◻️'} ${x.done ? `~${esc(x.title)}~` : esc(x.title)} · ${esc(x.assignee ?? '담당 없음')}`).join('\n'),
        },
      }] : []),
      {
        type: 'context', elements: [{
          type: 'mrkdwn',
          text: opts.done ? `${esc(opts.done.by)} 님이 ${opts.done.at}에 완료${opts.hasParts ? '(파트 모두 끝)' : ''} · ${esc(opts.createdBy)} 님이 등록` : `${esc(opts.createdBy)} 님이 업무로 등록했어요${opts.hasParts ? ' · 파트는 Team Task에서 체크해요' : ''}`,
        }],
      },
      { type: 'actions', elements: actions },
    ],
  };
}

/** 슬랙 글자에서 특별한 뜻이 있는 < > & 를 그대로 보이게 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
