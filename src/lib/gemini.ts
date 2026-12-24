// /taskbot 뒤에 쓴 자유로운 말을 Gemini(무료 요금제)로 알아듣기.
// 막히거나(한도 초과) 오류가 나면 { ok: false } 를 돌려주고, 부르는 쪽이 정해진 말 방식으로 넘어간다.
import { formatDateLabel } from './time';

export type AiIntent = {
  intent: 'create' | 'done' | 'delete' | 'mine' | 'team' | 'help';
  title?: string;
  assignees?: string[];
  kind?: 'dated' | 'weekly';
  date?: string;
  due?: string;
  description?: string;
  query?: string;
  days?: number;
};
export type AiResult = { ok: true; value: AiIntent } | { ok: false; reason: 'blocked' | 'error' };
export type Interpreter = (text: string, ctx: { today: string; members: string[] }) => Promise<AiResult>;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    intent: { type: 'STRING', enum: ['create', 'done', 'delete', 'mine', 'team', 'help'] },
    title: { type: 'STRING' },
    assignees: { type: 'ARRAY', items: { type: 'STRING' } },
    kind: { type: 'STRING', enum: ['dated', 'weekly'] },
    date: { type: 'STRING' },
    due: { type: 'STRING' },
    description: { type: 'STRING' },
    query: { type: 'STRING' },
    days: { type: 'INTEGER' },
  },
  required: ['intent'],
};

export function buildPrompt(today: string, members: string[]): string {
  return [
    '너는 팀 업무 관리 앱 "Team Task"의 슬랙 명령어 해석기다. 사용자가 쓴 한 줄을 JSON 하나로 바꾼다.',
    `오늘은 ${today} (${formatDateLabel(today)}). 날짜는 모두 YYYY-MM-DD 로 쓴다. "금요일"은 오늘 이후 가장 가까운 금요일.`,
    `팀원 이름: ${members.join(', ') || '(없음)'}. assignees 에는 이 목록에 있는 이름만 그대로 쓴다("민지한테" → "민지"처럼 조사를 뗀다).`,
    'intent:',
    '- create: 새 업무 등록. title 은 짧은 업무 이름(담당자·날짜·"맡겨 줘" 같은 말은 빼기). 기간이 있거나 "~까지"면 kind=weekly, date=시작일(없으면 오늘), due=마감일. 하루에 하는 일이면 kind=dated, date=그날.',
    '- done: 어떤 업무를 끝냈다는 말. query 에 업무 이름의 핵심 단어.',
    '- delete: 업무를 지우거나 없애 달라는 말. query 에 업무 이름의 핵심 단어(이름이 없으면 비움).',
    '- mine: 내가 할 일이나 남은 업무를 묻는 말.',
    '- team: 어느 날 팀 전체 할 일을 묻는 말. days=오늘부터 며칠 뒤(오늘 0, 내일 1).',
    '- help: 위 어디에도 안 맞는 말.',
    '모르는 칸은 비워 둔다. 지어내지 않는다.',
  ].join('\n');
}

/** Gemini 답(JSON 글자)을 확인해서 쓸 수 있는 값만 남긴다 */
export function readIntent(raw: string): AiIntent | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const intents = ['create', 'done', 'delete', 'mine', 'team', 'help'] as const;
  if (!intents.includes(o.intent as AiIntent['intent'])) return null;
  const str = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 200) : undefined);
  const day = (x: unknown) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : undefined);
  return {
    intent: o.intent as AiIntent['intent'],
    title: str(o.title),
    assignees: Array.isArray(o.assignees) ? o.assignees.filter((a): a is string => typeof a === 'string').slice(0, 20) : [],
    kind: o.kind === 'weekly' || o.kind === 'dated' ? o.kind : undefined,
    date: day(o.date),
    due: day(o.due),
    description: str(o.description),
    query: str(o.query),
    days: typeof o.days === 'number' && o.days >= 0 && o.days <= 31 ? Math.floor(o.days) : 0,
  };
}

/** GEMINI_API_KEY 가 있으면 해석기를 만든다(없으면 null: 정해진 말 방식만) */
export function geminiFromEnv(fetcher: typeof fetch = fetch): Interpreter | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  const model = process.env.GEMINI_MODEL?.trim() || 'gemini-flash-lite-latest';
  return async (text, ctx) => {
    try {
      const res = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: buildPrompt(ctx.today, ctx.members) }] },
          contents: [{ role: 'user', parts: [{ text: text.slice(0, 500) }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
        }),
        // 늦으면 슬랙 쪽은 [등록 창 열기] 버튼으로 이어 가므로 넉넉히 기다린다
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 429) { console.warn('[gemini] 무료 한도에 막혔어요(429)'); return { ok: false, reason: 'blocked' }; }
      if (!res.ok) {
        // 구글이 알려 준 이유를 Vercel 기록에 남긴다(키 값은 안 남김): 모델 이름이 틀리면 404, 키가 틀리면 400/403
        const why = await res.text().then((t) => { try { return (JSON.parse(t) as { error?: { message?: string } }).error?.message ?? t; } catch { return t; } }).catch(() => '');
        console.warn(`[gemini] 오류 ${res.status} (모델 ${model}): ${String(why).slice(0, 300)}`);
        return { ok: false, reason: 'error' };
      }
      const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const value = readIntent(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
      if (!value) { console.warn(`[gemini] 알아들을 수 없는 답: ${JSON.stringify(data).slice(0, 300)}`); return { ok: false, reason: 'error' }; }
      return { ok: true, value };
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      console.warn(timeout ? `[gemini] 8초 안에 답이 없었어요 (모델 ${model})` : `[gemini] 연결 실패: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, reason: 'error' };
    }
  };
}
