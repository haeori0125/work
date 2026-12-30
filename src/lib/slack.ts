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

/** `/taskbot 글자` 를 무엇을 하라는 건지로 */
export type SlackCommand =
  | { kind: 'link'; code: string }
  | { kind: 'unlink' }
  | { kind: 'help' }
  | { kind: 'chat'; say: 'hi' | 'thanks' }
  | { kind: 'info'; query: string }
  | { kind: 'move'; query: string; when: string }
  | { kind: 'handoff'; query: string; to: string }
  | { kind: 'edit'; query: string }
  | { kind: 'mine' }
  | { kind: 'done'; query: string }
  | { kind: 'delete'; query: string }
  | { kind: 'team'; days: number }
  | { kind: 'week'; offset: number; mine: boolean; who?: string; left?: boolean }
  | { kind: 'day'; when: string; mine: boolean; who?: string }
  | { kind: 'overdue'; mine: boolean; who?: string }
  | { kind: 'deadline'; mine: boolean; who?: string }
  | { kind: 'person'; name: string }
  | { kind: 'undo'; query: string }
  | { kind: 'doing'; query: string }
  | { kind: 'lecture'; offset: number; mine: boolean; who?: string; when?: string; range?: string }
  | { kind: 'onsiteWeek'; offset?: number; changes?: boolean }
  | { kind: 'onsiteNext'; mine: boolean; who?: string }
  | { kind: 'onsite'; text: string }
  | { kind: 'assign'; text: string }
  | { kind: 'create'; title: string };

/** 등록으로 읽혔지만 질문·부탁처럼 보이는 말("민지 언제 와?", "이거 어떻게 해") → 못 알아들었다고 말하는 게 낫다 */
/**
 * Gemini 없이 등록 말에서 날짜·담당·제목 뽑기.
 * "오늘 나의 할 일에 교재 검수 추가해 줘" → 오늘 · 나 · "교재 검수"
 * 등록하라는 말(추가·넣어·등록·맡겨·만들어)이 없으면 null
 */
export function readCreateWords(raw: string, today: string, me: { id: number; name: string }, members: { id: number; name: string }[]):
  { title: string; startDate: string; dueDate: string | null; assigneeIds: number[] } | null {
  let t = normalizeAsk(raw);
  if (!/추가|넣어|등록|맡겨|만들어|부탁/.test(t)) return null;
  const ids: number[] = [];
  // 기간: "~까지"
  let dueDate: string | null = null, startDate = today;
  const until = t.match(new RegExp(`(${DATE_PHRASE.source})\\s*까지`));
  if (until) { dueDate = resolveDay(until[1], today); t = t.replace(until[0], ' '); }
  const day = t.match(DATE_PHRASE);
  if (day) { const d = resolveDay(day[0].trim(), today); if (d) startDate = d; t = t.replace(day[0], ' '); }
  if (dueDate && dueDate < startDate) dueDate = null;
  // 사람: "나의/내/나/제" 와 팀원 이름(조사 떼고)
  if (/(?:^|\s)(?:나의|내|나|제|저의|저)(?:\s|$|한테|에게)/.test(t)) { ids.push(me.id); t = t.replace(/(?:^|\s)(?:나의|내|나|제|저의|저)(?=\s|$|한테|에게)/g, ' '); }
  for (const m of members) {
    for (const k of [m.name, ...(m.name.length >= 3 ? [m.name.slice(1)] : [])]) {
      const re = new RegExp(`(?:^|\\s)${k}\\s*(?:님|씨)?\\s*(?:의|한테|에게|이|가|은|는|도)?(?=\\s|$)`);
      if (re.test(t)) { if (!ids.includes(m.id)) ids.push(m.id); t = t.replace(re, ' '); break; }
    }
  }
  const title = t
    .replace(/(?:할\s*일|업무|일정)\s*(?:에|으로|로)(?=\s|$)/g, ' ')
    .replace(/(?:을|를)?\s*(?:업무로|할\s*일로)?\s*(?:추가|넣어|등록|맡겨|만들어|부탁)\S*(?:\s*(?:줘|주세요|줄래|해\s*줘|할게|해|요))*\s*$/, ' ')
    .replace(/\s+/g, ' ').trim().replace(/(?:을|를)$/, '').trim();
  if (!title) return null;
  return { title: title.slice(0, 100), startDate, dueDate, assigneeIds: ids };
}

export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  if (/맡겨|맡아|부탁|등록|추가해|만들어|넣어\s*줘|까지/.test(t)) return false;
  return /[?？]\s*$|뭐|뭘|무슨|언제|누가|누구|어디|어떻게|몇\s|왜|알려|보여|있어|있나|있니|인가|할까|돼\s*$|되나|야\s*$|니\s*$|해\s*줘\s*$|줘\s*$|주세요\s*$/.test(t);
}

/** 띄어쓰기·줄임말을 한 가지로: "이번주"→"이번 주", "금욜"→"금요일", "할일"→"할 일" */
export function normalizeAsk(text: string): string {
  return text.trim()
    .replace(/\s*(?:✅|☑️|✔️|✔)\s*$/u, ' 완료')
    .replace(/[?？!~.]+$/, '')
    .replace(/했습니다|했어요/g, '했어').replace(/났습니다|났어요/g, '났어').replace(/냈습니다|냈어요/g, '냈어')
    .replace(/시작합니다|시작할게요/g, '시작할게').replace(/(?:해|해\s*)?주세요|해주실래요|해줄래/g, (m) => (m.startsWith('해') ? '해 줘' : '줘'))
    .replace(/있나요|있어요|있습니까|있니/g, '있어').replace(/뭐예요|뭔가요|뭐에요/g, '뭐야').replace(/해요$/, '해')
    .replace(/(^|\s)제가(?=\s|$)/g, '$1내가').replace(/(^|\s)제(?=\s)/g, '$1내').replace(/(^|\s)저(?=\s|$)/g, '$1나').replace(/(^|\s)저는(?=\s)/g, '$1나는')
    .replace(/다음\s*주\s*말/g, '다음 주').replace(/(?:이번\s*)?주말/g, '이번 주')
    .replace(/이번주|이번\s+주/g, '이번 주').replace(/다음주|담주|차주|다음\s+주/g, '다음 주').replace(/저번\s*주|지난주|지난\s+주/g, '지난 주')
    .replace(/([월화수목금토일])욜/g, '$1요일')
    .replace(/할일/g, '할 일').replace(/뭐해/g, '뭐 해').replace(/뭐있어/g, '뭐 있어').replace(/내할/g, '내 할')
    .replace(/\s+/g, ' ');
}

/** "남은 할 일", "안 끝난 거"면 이번 주 목록에서 끝낸 건 빼고 보여 준다 */
export function parseCommand(text: string): SlackCommand {
  // 수요일 밤 행정업무 글과 같은 모양: "출근 정리", "주간 출근", "이번 주 출근 명단 정리"
  {
    const t0 = text.trim();
    const wk = /다음\s*주|담주|차주/.test(t0) ? 1 : /지난\s*주|저번\s*주|전주/.test(t0) ? -1 : 0;
    const change = /빼\s*(?:줘|주세요|자|기)|대신|넣어|바꿔\s*(?:줘|주세요)|교체해|제외해/.test(t0);
    // 바뀐 출근만: "출근 바뀐 거", "이번 주 출근 변경", "빠진 사람", "추가된 사람"
    if (!change && /(?:출근|강의|현장).*(?:바뀐|변경|변동)|(?:바뀐|변경된|변동된)\s*(?:출근|거|것|사람)|(?:빠진|추가된|대신\s*가는)\s*(?:사람|거|출근)/.test(t0)) return { kind: 'onsiteWeek', offset: wk, changes: true };
    // 수요일 밤 행정업무 글과 같은 모양: "출근 정리", "주간 출근", "이번 주 출근 명단 정리"
    if (!change && /출근\s*(?:명단\s*)?(?:정리|요약|공지|표)|주간\s*출근|출근\s*(?:몇\s*번|횟수)/.test(t0)) return { kind: 'onsiteWeek', offset: wk };
    // 다음 출근: "나 언제 출근해", "다음 출근 언제야", "민지 다음 출근"
    const nx = t0.match(/^(?:(나|내|제|저)|([가-힣]{2,4}))?\s*(?:님|씨)?\s*(?:은|는|이|가|의)?\s*(?:(?:다음|담)\s*(?:출근|강의|현장)(?:\s*(?:언제(?:야|예요|지)?|며칠|일정))?|언제\s*(?:출근|나가|강의)(?:해|하지|야|예요)?|(?:출근|강의)\s*(?:언제|며칠)(?:야|예요|해|하지)?)\s*[?？]?$/);
    if (nx && !/주|오늘|내일|모레|요일|\d/.test(t0)) return nx[2] && !/^(?:다음|이번|지난)$/.test(nx[2]) ? { kind: 'onsiteNext', mine: false, who: nx[2] } : { kind: 'onsiteNext', mine: true };
  }
  // 기간 출근: "12/31-1월 한 달간 출근 일정", "1월 출근", "12/31~1/15 내 출근", "다음 달 민지 출근"
  const rg = readRange(text, kstToday());
  if (rg && /출근|강의|현장|근무|나와|나오/.test(text) && !/빼|대신|추가|넣어|바꿔|교체|제외/.test(text)) {
    const rest = parseCommand0(`${text.replace(rg.match, ' ')} 이번 주`.replace(/\s+/g, ' ').trim());
    const base = rest.kind === 'lecture' ? rest : { kind: 'lecture' as const, offset: 0, mine: isMe(text.replace(rg.match, ' ')) };
    return { ...base, when: undefined, range: rg.match.trim() };
  }
  const c = parseCommand0(text);
  if (c.kind === 'week' && /남은|남아|안\s*끝난|못\s*끝낸|미완료|아직\s*안/.test(text)) return { ...c, left: true };
  return c;
}

function parseCommand0(text: string): SlackCommand {
  const raw = text.trim();
  const t = normalizeAsk(raw);
  // "오늘 나의 할 일에 교재 검수 추가해 줘", "내일 민지 업무로 회의 준비 넣어 줘": 새 업무 등록
  // ("1/2 업무에 승하 추가" 처럼 사이에 사람 이름 하나만 있으면 담당 추가)
  const addTo = t.match(/(?:할\s*일|업무|일정)\s*(?:에|으로|로)\s+(\S.*?)\s*(?:추가|넣어|등록|만들어)/);
  if (addTo && !/빼|대신|출근|강의|현장/.test(t) && !/^(?:나|저|[가-힣]{2,4}(?:님|씨)?)\s*(?:을|를|도)?$/.test(addTo[1])) return { kind: 'create', title: raw };
  // 먼저 보는 말: "오늘 누가 뭐 해" → 팀 / "미완료", "안 끝난 거", "민지 못 끝낸 거"
  if (/^(?:안녕|하이|hi|hello|ㅎㅇ|머지|뭐지|뭐야|뭔데|뭐임|ㅁㅈ|\?+)$|^(?:안녕|하이|hi|hello)/i.test(t)) return { kind: 'chat', say: 'hi' };
  if (/^(?:고마워|고맙|감사|땡큐|thx|thanks|ㄱㅅ|ㄳ)/i.test(t)) return { kind: 'chat', say: 'thanks' };
  if (/명령어|사용법|도움말|뭐\s*(?:물어볼|물어봐도)|뭘\s*물어|어떤\s*(?:거|걸|말)\s*(?:할|물어|알아)/.test(t)) return { kind: 'help' };
  // 마감: "오늘 마감", "마감 임박한 거", "곧 마감인 거", "마감 얼마 안 남은 거"
  const dl = t.match(/^(?:(내|나)\s*)?(?:오늘|이번\s*주|곧|다가오는)?\s*(?:마감|데드라인|기한)\s*(?:임박(?:한)?|인|이|가|얼마\s*안\s*남은|다가오는|언제(?:야)?|뭐(?:야)?|있어|되는)?\s*(?:거|것|업무|일)?\s*(?:뭐\s*있어|뭐야|알려\s*줘|보여\s*줘)?$/);
  if (dl && !/지난|넘은/.test(t)) return { kind: 'deadline', mine: !!dl[1] };
  // "나를 포함한 전체", "팀 전체 남은 거", "모두 할 일": 내 것만이 아니라 팀 전체
  if (/전체|모두|다들|전원|모든\s*사람|우리\s*팀|팀\s*(?:전체|업무|할\s*일)|^팀\s/.test(t) && !/출근|강의|현장|근무|나와|나오/.test(t) && !/완료|끝났|끝냈|삭제|지워|수정|고쳐|맡겨|등록|추가해|빼|대신/.test(t)) {
    const off = /다음\s*주/.test(t) ? 1 : /지난\s*주/.test(t) ? -1 : 0;
    if (/밀린|지난\s*업무|늦은|지연/.test(t)) return { kind: 'overdue', mine: false };
    if (/마감|기한/.test(t)) return { kind: 'deadline', mine: false };
    if (/이번\s*주|다음\s*주|지난\s*주/.test(t)) return { kind: 'week', offset: off, mine: false };
    const d = t.match(/^(?:.*?\s)?(오늘|내일|모레)(?:\s|$)/);
    if (d) return { kind: 'team', days: d[1] === '내일' ? 1 : d[1] === '모레' ? 2 : 0 };
    if (/[월화수목금토일]요일|\d{1,2}\s*[/.월]\s*\d{1,2}|\d{1,2}일(?!정)/.test(t)) return { kind: 'day', when: t, mine: false };
    if (/남은|안\s*끝난/.test(t) || (/전체|모두|다들|전원/.test(t) && /할\s*일|업무|일정|뭐\s*(?:해|있)/.test(t))) return { kind: 'week', offset: 0, mine: false };
  }
  const who0 = /나와|나오|출근|강의|현장|근무/.test(t) ? null : t.match(/^(오늘|내일|모레)\s*(?:누가|누구|다들|팀|전체)/);
  if (who0) return { kind: 'team', days: who0[1] === '내일' ? 1 : who0[1] === '모레' ? 2 : 0 };
  const left0 = t.match(/^(?:([가-힣]{2,4})\s*(?:님|씨)?\s*(?:의|가|이|는)?\s*)?(?:미완료|안\s*끝난|못\s*끝낸|아직\s*안\s*(?:한|끝난)|안\s*한)\s*(?:거|것|일|업무)?\s*(?:뭐\s*있어|뭐야|알려\s*(?:줘|주세요)?|있어)?\s*[?？]?$/);
  if (left0) return left0[1] && !/^(?:내|나|제|저|우리)$/.test(left0[1]) ? { kind: 'person', name: left0[1] } : { kind: 'mine' };
  const qa = parseAsk(raw, t);
  if (qa) return qa;
  const r = parseCore(t);
  if (r.kind !== 'create') return r;
  return parseExtra(t) ?? { kind: 'create', title: raw };
}

// 업무 이름이 아니라 날짜·사람·출근 얘기인 말("오늘 일정 어떻게 돼", "내 출근 언제야")
const TIME_WORD = /^(?:내|나|저|제|우리|팀|전체)(?:\s|$)|오늘|내일|모레|어제|그저께|이번\s*주|다음\s*주|지난\s*주|주말|출근|강의|현장|근무|^(?:업무|할\s*일|일정|일)$/;
const DATE_PHRASE = /(?:다음\s*주\s*|이번\s*주\s*)?[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}\s*일?|(?:^|\s)\d{1,2}일|오늘|내일|모레|다음\s*주|이번\s*주\s*말/;

/**
 * 업무 하나에 대한 질문과 부탁
 * - 묻기: "검수 누가 해?", "검수 담당 누구야", "검수 언제까지야", "검수 끝났어?", "검수 어떻게 됐어"
 * - 날짜 옮기기: "검수 금요일로 미뤄 줘", "검수 마감 12/30으로 바꿔 줘", "검수 하루 미뤄 줘"
 * - 넘기기: "검수 민지한테 넘겨 줘"
 */
function parseAsk(raw: string, t: string): SlackCommand | null {
  const q = (s: string) => s.trim().replace(/\s*(?:업무|일|건)$/, '').replace(/\s*(?:은|는|이|가|을|를)$/, '').trim();
  // "검수 끝났어?" — 물음표가 있으면 완료 처리가 아니라 묻기
  const doneQ = /[?？]\s*$/.test(raw) && t.match(/^(.+?)\s*(?:은|는|이|가)?\s*(?:다\s*)?(?:끝났어|끝났나|했어|했나|됐어|됐나|완료\s*(?:됐어|했어|됐나))$/);
  if (doneQ && q(doneQ[1]) && !TIME_WORD.test(q(doneQ[1]))) return { kind: 'info', query: q(doneQ[1]) };
  const info = t.match(/^(.+?)\s*(?:은|는|이|가|을|를)?\s*(?:누가\s*(?:해|하지|해야\s*돼|맡았어|맡았지|담당(?:이야)?)|담당(?:자)?\s*(?:누구(?:야)?|는\s*누구(?:야)?|가\s*누구(?:야)?)|누구\s*(?:거|꺼|담당|일)(?:야)?|언제(?:까지)?\s*(?:야|해|하지|해야\s*돼|마감이야|였지)?|마감\s*(?:이\s*)?(?:언제(?:야)?|일(?:이\s*언제야)?|며칠이야)|어떻게\s*(?:됐어|돼|되고\s*있어|돼\s*가)|진행\s*(?:상황|상태|어떻게\s*돼)?|상태|정보|(?:일정|날짜|기간|스케줄)\s*(?:이|은)?\s*(?:언제(?:야)?|어떻게\s*돼|알려\s*(?:줘|주세요)|뭐야)?|어디까지\s*(?:했어|됐어)|몇\s*(?:파트|개)\s*(?:남았어|했어))$/);
  if (info && q(info[1]) && !TIME_WORD.test(q(info[1])) && !new RegExp(`^(?:${DATE_PHRASE.source})$`).test(q(info[1])) && !/^\d{1,2}\s*[/.월-]/.test(q(info[1])) && !/^(?:누가|누구|뭐|언제)/.test(info[1])) return { kind: 'info', query: q(info[1]) };
  // 날짜 옮기기
  const mv = t.match(/^(.+?)\s*(?:으로|로)\s*(?:미뤄|미루|옮겨|연기|바꿔|변경|당겨|조정)\s*(?:줘|주세요|해\s*줘|할래|해|하자)?$/);
  if (mv && !/대신|출근|강의|현장/.test(t)) {
    const m = new RegExp(DATE_PHRASE.source).exec(mv[1]);
    if (m) {
      const query = q(mv[1].slice(0, m.index).replace(/\s*(?:마감일|마감|날짜|기한)\s*(?:을|를)?\s*$/, '').replace(/\s*(?:을|를)$/, ''));
      if (query && !TIME_WORD.test(query)) return { kind: 'move', query, when: mv[1].slice(m.index).trim() };
    }
  }
  const shift = t.match(/^(.+?)\s*(?:을|를)?\s*(?:(?:마감|날짜)\s*)?(하루|이틀|사흘|일주일|한\s*주|\d+\s*일)\s*(?:만|더)?\s*(미뤄|미루|연기|늦춰|당겨|앞당겨)\s*(?:줘|주세요|해\s*줘|할래)?$/);
  if (shift && q(shift[1])) {
    const n = /하루/.test(shift[2]) ? 1 : /이틀/.test(shift[2]) ? 2 : /사흘/.test(shift[2]) ? 3 : /일주일|한\s*주/.test(shift[2]) ? 7 : Number(shift[2].replace(/\D/g, ''));
    return { kind: 'move', query: q(shift[1]).replace(/\s*(?:마감|날짜)$/, ''), when: `${/당겨/.test(shift[3]) ? '-' : '+'}${n}` };
  }
  // 넘기기: "검수 민지한테 넘겨 줘" (사람이 앞에 오면 "민지한테 검수 맡겨 줘" = 새 업무 등록)
  const ho = t.match(/^(.+?)\s*(?:을|를)?\s*([가-힣]{2,4})\s*(?:님|씨)?\s*(?:한테|에게|께)\s*(?:넘겨|토스|패스|인계|넘길게|넘기기|맡겨)\s*(?:줘|주세요|해\s*줘|할게|해)?$/);
  if (ho && q(ho[1])) return { kind: 'handoff', query: q(ho[1]), to: ho[2] };
  return null;
}

/** 기본 규칙이 등록으로 읽은 말 중에서 질문·명령으로 보이는 것 */
function parseExtra(t: string): SlackCommand | null {
  if (/^(?:도와\s*(?:줘|주세요)|도움|헬프|사용\s*방법|뭐\s*할\s*수\s*있(?:어|니|나|지)|뭘\s*할\s*수|어떻게\s*(?:써|쓰는|해|하는))/.test(t)) return { kind: 'help' };
  if (/^(?:내|나|제|저)\s*(?:일정|스케줄)\s*(?:알려\s*(?:줘|주세요)|뭐야|어때)?\s*[?？]?$/.test(t)) return { kind: 'mine' };
  // 내 것: "내 거", "내가 할 거 뭐야", "나 뭐 해야 돼", "할 일 목록", "남은 일"
  if (/^(?:내|나|제|저)(?:가|는)?\s*(?:할\s*(?:거|것|일)|거|꺼|것)|해야\s*(?:돼|하는|할|되는)|^할\s*(?:일|거)\s*(?:목록|리스트)?\s*(?:뭐\s*있어|뭐야|알려\s*줘)?\s*[?？]?$|^남은\s/.test(t)
    && !/까지|맡겨|해\s*줘$/.test(t)) return { kind: 'mine' };
  // 사람 것: "민지꺼", "민지 거"
  const poss = t.match(/^([가-힣]{2,4})\s*(?:님|씨)?\s*(?:꺼|거|것)\s*(?:뭐\s*있어|뭐야|보여\s*줘|알려\s*줘)?\s*[?？]?$/);
  if (poss) return { kind: 'person', name: poss[1] };
  if (/뭐|누가|누구|언제|몇/.test(t)) return null;
  // 완료: "검수 끝", "검수 했어", "검수 다 함", "검수 완료 처리해 줘", "검수 체크", "검수 마쳤어"
  const done = t.match(/^(.+?)\s*(?:을|를|은|는)?\s*(?:끝|했어(?:요)?|했음|다\s*(?:함|했음|했다|끝냄)|완료\s*(?:처리|체크)?\s*(?:해\s*줘|해\s*주세요|해|함)?|체크\s*(?:해\s*줘|해\s*주세요|함)?|마쳤(?:어|어요|음)|끝냈(?:음|다)|끝났(?:음|다)|마무리(?:\s*(?:했어|함|했음|해\s*줘|됐어|완료))?|끝내기|완료\s*할게|끝냈어|끝)\s*[.!~]*$/);
  if (done && done[1].trim()) return { kind: 'done', query: done[1].trim() };
  // 되돌리기: "검수 다시 해야 돼", "검수 아직 안 했어", "검수 미완료로"
  const undo = t.match(/^(.+?)\s*(?:을|를|은|는)?\s*(?:다시\s*해야\s*(?:돼|해|함)|아직\s*안\s*(?:했어|끝났어)(?:요)?|미완료로(?:\s*바꿔\s*줘)?|안\s*한\s*걸로|아직(?:이야|이에요|임)?|아직\s*안\s*했어)\s*[.!~]*$/);
  if (undo && undo[1].trim()) return { kind: 'undo', query: undo[1].trim() };
  // 지우기: "검수 없애 줘", "검수 지워 버려"
  const del = t.match(/^(.+?)\s*(?:을|를)?\s*(?:없애\s*(?:줘|주세요)?|지워\s*버려|삭제해|빼\s*줘|목록에서\s*빼\s*줘)\s*[.!~]*$/);
  if (del && del[1].trim()) return { kind: 'delete', query: del[1].trim().replace(/^(?:업무|할\s*일|일)$/, '') };
  // 고치기: "검수 수정", "검수 고쳐 줘", "검수 바꿔 줘", "검수 날짜 바꿔 줘"
  const edit = t.match(/^(.+?)\s*(?:을|를)?\s*(?:(?:이름|제목|날짜|마감|내용|담당)\s*)?(?:수정\s*(?:해\s*줘|할래|하기|해)?|고쳐\s*(?:줘|주세요)?|바꿔\s*(?:줘|주세요)?|변경\s*(?:해\s*줘)?)\s*[.!~]*$/);
  if (edit && edit[1].trim()) return { kind: 'edit', query: edit[1].trim().replace(/^(?:업무|할\s*일|일)$/, '') };
  return null;
}

function parseCore(t: string): SlackCommand {
  const link = t.match(/^(?:연결|link)\s+(\d{6})$/i);
  if (link) return { kind: 'link', code: link[1] };
  if (/^(?:연결|link)$/i.test(t)) return { kind: 'help' };
  if (/^(?:해제|unlink)$/i.test(t)) return { kind: 'unlink' };
  const edit = t.match(/^(?:수정|edit)(?:\s+(.*))?$/i);
  if (edit) return { kind: 'edit', query: (edit[1] ?? '').trim() };
  if (/^(?:도움말|help|\?|사용법|명령어|기능|뭐\s*할\s*수\s*있어(?:요)?\??|어떻게\s*써(?:요)?\??)$/i.test(t)) return { kind: 'help' };
  // 업무 담당 바꾸기: "1/2 업무에서 이현은 빼 줘", "검수 담당 민지 대신 승하" (출근 얘기는 아래)
  if (/업무|할\s*일|담당/.test(t) && /빼|빠지|빠져|제외|없애|대신|→|->|바꿔|교체|추가|넣어/.test(t) && !/출근|현장|강의|수업/.test(t)) return { kind: 'assign', text: t };
  // 현장 출근 바꾸기: "수요일 강남 민지 대신 승하", "이번 주 출근 나 빼 줘", "목요일 대치 나 추가"
  // (요일만 있고 지점·출근 말이 없으면 서버에서 강의 이름과 맞춰 보고, 아니면 업무 등록으로)
  if (/출근|현장|강의|수업|근무|지점|[가-힣]점(?:\s|$|에|은|는)|[월화수목금토일]요일/.test(t) && /대신|→|->|바꿔|바꾸|교체|빼|빠질|빠져|빠지|제외|추가|넣어|나갈|들어갈/.test(t)
    || /\S+\s*대신\s*\S+/.test(t) && /[월화수목금토일]요일|\d{1,2}\s*[/.]\s*\d{1,2}|다음\s*주|이번\s*주/.test(t)) return { kind: 'onsite', text: t };
  const mine = isMe(t);
  const weekOffset = /다음\s*주|담주|차주/.test(t) ? 1 : /지난\s*주|저번\s*주|전주/.test(t) ? -1 : 0;
  // 되돌리기: "검수 취소", "검수 되돌려 줘", "검수 안 끝났어" ("완료 취소"는 완료를 떼고)
  const undo = t.match(/^(?:취소|되돌리기|되돌려)\s+(.+)$/)
    ?? t.match(/^(.+?)\s*(?:을|를)?\s*(?:완료\s*)?(?:취소(?:해\s*줘|할래)?|되돌려\s*(?:줘|주세요)?|안\s*끝났어(?:요)?|다시\s*할래|다시\s*해야\s*(?:돼|해|함))\s*[.!~]*$/);
  if (undo && undo[1].trim()) return { kind: 'undo', query: undo[1].trim().replace(/\s*완료$/, '') };
  // 진행 중으로: "검수 시작", "검수 하는 중", "검수 진행 중"
  const doing = t.match(/^(?:시작)\s+(.+)$/)
    ?? t.match(/^(.+?)\s*(?:을|를)?\s*(?:시작(?:했어(?:요)?|할게(?:요)?|함)?|하는\s*중(?:이야|이에요)?|진행\s*중(?:이야|이에요)?|하고\s*있어(?:요)?)\s*[.!~]*$/);
  if (doing && doing[1].trim()) return { kind: 'doing', query: doing[1].trim() };
  // 업무 지우기: "삭제", "삭제 검수", "검수 삭제해 줘", "검수 지워 줘" ("업무 삭제"처럼 이름 없이 쓰면 고르기)
  const del = t.match(/^(?:삭제|지우기|delete)(?:\s+(.*))?$/i)
    ?? t.match(/^(.+?)\s*(?:을|를)?\s*(?:삭제\s*(?:해\s*줘|해\s*주세요|할래|하기)?|지워\s*(?:줘|주세요)?)\s*[.!~]*$/i);
  if (del) return { kind: 'delete', query: (del[1] ?? '').trim().replace(/^(?:업무|할\s*일|일)$/, '') };
  // 업무 끝내기: "완료 검수", "검수 완료", "검수 끝났어", "검수 다 했어"
  const done = t.match(/^(?:완료|끝|done)\s+(.+)$/i)
    ?? t.match(/^(.+?)\s*(?:을|를)?\s*(?:완료(?:했어(?:요)?|함|요)?|끝(?:났어|냈어|났어요|냈어요|남|냄)|다\s*했어(?:요)?|done)\s*[.!~]*$/i);
  if (done && done[1].trim()) return { kind: 'done', query: done[1].trim() };
  // 아래 목록 질문은 날짜·질문 말을 빼고 남는 게 없을 때만("금요일 회의 자료 만들기"는 등록)
  const rest = t
    .replace(/다음\s*주|담주|차주|지난\s*주|저번\s*주|전주|이번\s*주|금주|주간|this\s*week/gi, ' ')
    .replace(/[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}(?:\s*일(?!정))?|(?:^|\s)\d{1,2}일(?!정)|어제|그저께|그제/g, ' ')
    .replace(/(?:^|\s)(?:내|나|제|저|나의|우리|팀|전체)(?=\s|$|가|는|의)/g, ' ')
    .replace(/할\s*일|업무|일정|일|거|것|목록|리스트|뭐(?:\s*(?:있어|있지|있나|야|남았어|남았지|해야\s*(?:돼|해)|해(?:요)?|하지|했어))?|알려\s*(?:줘|주세요)?|보여\s*(?:줘|주세요)?|확인(?:\s*해\s*줘)?|어떻게\s*돼|언제(?:야|예요|지|까지)?|다가오는|좀|은|는|이|가|에|의|요|[?？!.~]/g, ' ')
    .trim();
  const ask = (...words: RegExp[]) => words.some((w) => w.test(rest)) && !rest.replace(new RegExp(words.map((w) => w.source).join('|'), 'g'), '').trim();
  // 현장 강의: "이번 주 강의", "다음 주 현장 강의"
  // 출근 = 현장 강의 출근. "이번 주 출근", "내 출근 언제야", "다음 주 민지 출근", "강의 일정"
  if (/강의|수업|출근|현장|근무자|근무|명단|출근자|(?:누가|누구)\s*(?:나와|나오|가|와)/.test(t)) {
    const dayWord = /[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}\s*일?|오늘|내일|모레/.exec(t)?.[0];
    const when = dayWord ? (dayWord === '오늘' || dayWord === '내일' || dayWord === '모레' ? dayWord : t) : undefined;
    const left = t
      .replace(/다음\s*주|담주|차주|지난\s*주|저번\s*주|이번\s*주|금주/g, ' ')
      .replace(/[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}\s*일?|오늘|내일|모레/g, ' ')
      .replace(/근무자|출근자|명단|누가\s*(?:나와|나오|가|와|해|하지|출근해|출근하지)?(?:요)?|누구\s*(?:나와|나오|야|예요|지)?|나와(?:요)?|나오는\s*(?:사람|날)?|가는\s*사람|하는\s*사람|사람|있어|목록|리스트/g, ' ')
      .replace(/현장|강의|수업|일정|시간표|출근|근무|스케줄|좀|언제(?:야|예요|지|더라)?|며칠|무슨\s*요일|알려\s*(?:줘|주세요)?|보여\s*(?:줘|주세요)?|뭐\s*(?:있어|야)?|있어|해|하는\s*날|날|[?？!.~]/g, ' ')
      .replace(/(?:^|\s)(?:내|나|제|저|나의)(?=\s|$|는|가|의)/g, ' ')
      .replace(/\s+(?:은|는|이|가|의|님)(?=\s|$)/g, ' ')
      .trim();
    // 사람·지점·날짜 없이 "이번 주 출근", "다음 주 누가 출근해": 목요일~수요일 한 주 명단
    if (!left && !when && !mine) return { kind: 'onsiteWeek', offset: weekOffset };
    if (!left) return { kind: 'lecture', offset: weekOffset, mine, when };
    const name = left.match(/^([가-힣A-Za-z]{2,10})\s*(?:님|씨)?$/) ?? left.match(/^([가-힣A-Za-z]{2,10}?)\s*(?:님|씨)?\s*(?:의|은|는|이|가)$/);
    if (name) return { kind: 'lecture', offset: weekOffset, mine: false, who: name[1], when };
  }
  // 사람 + 기간: "민지 이번 주 할 일", "승하 금요일 업무", "이현은 밀린 거", "민지 마감 임박" (팀원이 아니면 서버에서 등록으로)
  {
    const weekW = /이번\s*주|금주|주간|다음\s*주|담주|차주|지난\s*주|저번\s*주|전주/;
    const dayW = /[월화수목금토일]요일|\d{1,2}\s*(?:[/.]|월)\s*\d{1,2}(?:\s*일(?!정))?|오늘|내일|모레|어제|그저께|그제/;
    const overW = /밀린|놓친|못\s*한|미룬|마감\s*지난|기한\s*지난|늦은|지연된|지연/;
    const deadW = /마감\s*임박|임박|마감|기한|데드라인/;
    if (weekW.test(t) || dayW.test(t) || overW.test(t) || deadW.test(t)) {
      const left = t
        .replace(new RegExp(`${weekW.source}|${dayW.source}|${overW.source}|${deadW.source}`, 'g'), ' ')
        .replace(/할\s*일|업무|일정|목록|리스트|남은\s*(?:거|것|일)?|뭐(?:\s*(?:있어|있지|있나|야|남았어|남았지|해야\s*(?:돼|해)|해(?:요)?|하지|했어))?|알려\s*(?:줘|주세요)?|보여\s*(?:줘|주세요)?|확인(?:\s*해\s*줘)?|어떻게\s*돼|언제(?:야|예요|지|까지)?|다가오는|곧|있어|해야\s*돼|좀|거|것|꺼|일|[?？!.~]/g, ' ')
        .replace(/\s+(?:은|는|이|가|의|님|씨|한테)(?=\s|$)/g, ' ')
        .trim();
      // "나 오늘 뭐 해", "내 내일 할 일" → 내 것만
      if (/^(?:내|나|내가|나는)$/.test(left)) {
        if (dayW.test(t)) return { kind: 'day', when: t, mine: true };
        if (weekW.test(t)) return { kind: 'week', offset: weekOffset, mine: true };
      }
      const nm = left.match(/^([가-힣A-Za-z]{2,10})$/);
      if (nm && !/^(?:내|나|제|저|나의|우리|팀|전체|오늘|내일|모레|이번|다음|지난|누가|누구|다들|모두)$/.test(nm[1])) {
        const who = nm[1];
        if (overW.test(t) && !weekW.test(t)) return { kind: 'overdue', mine: false, who };
        if (deadW.test(t) && !weekW.test(t) && !dayW.test(t)) return { kind: 'deadline', mine: false, who };
        if (dayW.test(t)) return { kind: 'day', when: t, mine: false, who };
        if (weekW.test(t)) return { kind: 'week', offset: weekOffset, mine: false, who };
      }
    }
  }
  // 밀린 업무: "지난 업무", "밀린 거", "마감 지난 거", "놓친 일"
  if (ask(/지난/, /밀린/, /놓친/, /못\s*한/, /미룬/, /마감\s*지난/, /기한\s*지난/, /늦은/, /늦/, /지연된/, /지연/) && !/주/.test(t)) return { kind: 'overdue', mine };
  // 마감 임박: "마감", "곧 마감", "마감 임박", "이번 주 마감"
  if (ask(/마감/, /기한/, /데드라인/, /임박/, /곧/, /다가오는/)) return { kind: 'deadline', mine };
  // 요일·날짜: "금요일 할 일", "다음 주 월요일", "12/26", "12월 26일"
  if (/[월화수목금토일]요일|\d{1,2}\s*[/.]\s*\d{1,2}|\d{1,2}\s*월\s*\d{1,2}\s*일|(?:^|\s)\d{1,2}일(?!정)|어제|그저께|그제/.test(t) && !rest) return { kind: 'day', when: t, mine };
  // 주: "이번 주 할 일", "다음 주 업무", "지난주 뭐 했어"
  if (/이번\s*주|금주|주간|다음\s*주|담주|차주|지난\s*주|저번\s*주|전주|this\s*week/i.test(t) && !rest) return { kind: 'week', offset: weekOffset, mine };
  // 사람: "민지 할 일", "민지 뭐 남았어", "민지 님 업무" (팀원이 아니면 서버에서 다른 뜻으로)
  const who = t.match(/^([가-힣A-Za-z]{2,10}?)\s*(?:님|씨)?\s*(?:의|이|가|는|한테)?\s*(?:할\s*일|업무|일정|남은\s*(?:거|일|업무)|뭐\s*(?:남았|있|해))/);
  if (who && /^(?:내가|나는|내|나)$/.test(who[1])) return { kind: 'mine' };
  if (who && !/^(?:내|나|제|저|우리|팀|전체|오늘|내일|모레|남은|이번|다음|지난|어제|늦은|지연된)$/.test(who[1])) return { kind: 'person', name: who[1] };
  // 목록 보기: "오늘", "팀", "전체" → 팀 전체 / "내 업무", "남은 거 뭐 있어?" 같은 질문 → 내 남은 업무
  const day = t.match(/^(오늘|내일|모레|팀|전체|today|tomorrow|team)\s*(?:(?:팀|전체)\s*)?(?:할\s*(?:일|거)|업무|일정|일|거|꺼)?\s*(?:확인(?:\s*해\s*줘)?|어떻게\s*돼|뭐가\s*있어)?\s*(?:뭐\s*(?:있어|야)?|알려\s*줘|보여\s*줘)?\s*[?？]?$/i);
  if (day) return { kind: 'team', days: /내일|tomorrow/i.test(day[1]) ? 1 : day[1] === '모레' ? 2 : 0 };
  if (/^(?:내\s*(?:업무|할\s*일)?|남은\s*(?:업무|일|거)?|목록|list|mine)$/i.test(t)
    || /(?:뭐|무엇|뭔|머)\s*(?:있|남|해)|남은|내\s*업무|내\s*할\s*일|할\s*일\s*(?:뭐|알려|보여)|알려\s*줘|보여\s*줘/.test(t)
    || /[?？]$/.test(t)) return { kind: 'mine' };
  return { kind: 'create', title: t };
}

/** "내", "나", "제" 가 들어가면 내 것만 */
export function isMe(t: string): boolean {
  return /(?:^|\s)(?:내|나|제|저)(?:\s|$|가|는|의|꺼|거)|^내(?!일)|나한테|나의|내꺼|내\s*거/.test(t);
}

/** "금요일", "다음 주 월요일", "12/26", "12월 26일", "2026-12-26" → 날짜. 모르면 null */
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** 오늘 이후로 가장 가까운 그 달(지난 달이면 내년) */
const yearOf = (m: number, today: string) => { const y = Number(today.slice(0, 4)), tm = Number(today.slice(5, 7)); return m < tm - 1 ? y + 1 : y; };

/**
 * 기간 말: "12/31-1/15", "12/31~15일", "12/31부터 1/15까지", "12/31-1월"(1월 말까지), "1월 (한 달)", "이번 달", "다음 달"
 * match 는 글에서 그 부분(지우고 나머지를 읽으려고)
 */
export function readRange(raw: string, today: string): { from: string; to: string; match: string } | null {
  const t = raw;
  const y0 = Number(today.slice(0, 4)), m0 = Number(today.slice(5, 7));
  const tail = '(?:\\s*(?:한\\s*달\\s*(?:간|동안)?|동안|간|전체|말|까지))*';
  // M/D ~ (M/D | D일 | N월)
  const a = t.match(new RegExp(`(\\d{1,2})\\s*[/.월]\\s*(\\d{1,2})\\s*일?\\s*(?:-|~|∼|부터)\\s*(?:(\\d{1,2})\\s*[/.]\\s*(\\d{1,2})|(\\d{1,2})\\s*월\\s*(\\d{1,2})\\s*일|(\\d{1,2})\\s*일|(\\d{1,2})\\s*월(?!\\s*\\d))${tail}`));
  if (a) {
    const from = resolveDay(`${a[1]}/${a[2]}`, today);
    if (!from) return null;
    const fy = Number(from.slice(0, 4)), fm = Number(from.slice(5, 7));
    let to: string | null = null;
    if (a[3]) to = resolveDay(`${a[3]}/${a[4]}`, from);
    else if (a[5]) to = resolveDay(`${a[5]}/${a[6]}`, from);
    else if (a[7]) to = `${fy}-${pad(fm)}-${pad(Number(a[7]))}`;
    else if (a[8]) { const m = Number(a[8]); const y = m < fm ? fy + 1 : fy; to = `${y}-${pad(m)}-${pad(lastDay(y, m))}`; }
    if (!to || to < from) return null;
    return { from, to, match: a[0] };
  }
  const rel = t.match(new RegExp(`(이번|다음|지난)\\s*달${tail}`));
  if (rel) {
    const k = rel[1] === '이번' ? 0 : rel[1] === '다음' ? 1 : -1;
    const d = new Date(Date.UTC(y0, m0 - 1 + k, 1));
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
    return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}`, match: rel[0] };
  }
  const mon = t.match(new RegExp(`(?:^|\\s)(\\d{1,2})\\s*월(?!\\s*\\d)${tail}`));
  if (mon) {
    const m = Number(mon[1]);
    if (m < 1 || m > 12) return null;
    const y = yearOf(m, today);
    return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}`, match: mon[0] };
  }
  return null;
}

export function resolveDay(raw: string, today: string): string | null {
  const iso = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[0];
  const md = raw.match(/(\d{1,2})\s*(?:[/.]|월)\s*(\d{1,2})/);
  if (md) {
    const y = Number(today.slice(0, 4));
    const pad = (n: number) => String(n).padStart(2, '0');
    let d = `${y}-${pad(Number(md[1]))}-${pad(Number(md[2]))}`;
    if (d < addDaysIso(today, -180)) d = `${y + 1}-${d.slice(5)}`; // 연초에 '12/30'이 아니라 내년 1월 같은 경우
    return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d) ? d : null;
  }
  if (/그저께|그제/.test(raw)) return addDaysIso(today, -2);
  if (/어제/.test(raw)) return addDaysIso(today, -1);
  if (/오늘/.test(raw)) return today;
  if (/모레/.test(raw)) return addDaysIso(today, 2);
  if (/내일/.test(raw)) return addDaysIso(today, 1);
  const dom = raw.match(/(?:^|\s)(\d{1,2})일(?!정)/);
  if (dom && !/[월화수목금토일]요일/.test(raw)) {
    // "26일": 이번 달, 이미 지났으면 다음 달
    const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)), dd = Number(dom[1]);
    const pad = (n: number) => String(n).padStart(2, '0');
    let d = `${y}-${pad(m)}-${pad(dd)}`;
    if (d < today) d = m === 12 ? `${y + 1}-01-${pad(dd)}` : `${y}-${pad(m + 1)}-${pad(dd)}`;
    return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(d) ? d : null;
  }
  const wd = raw.match(/([월화수목금토일])요일/);
  if (!wd) return null;
  const idx = '월화수목금토일'.indexOf(wd[1]);
  const offset = /다음\s*주|담주|차주/.test(raw) ? 1 : /지난\s*주|저번\s*주/.test(raw) ? -1 : 0;
  const todayIdx = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDaysIso(today, -todayIdx + offset * 7);
  let d = addDaysIso(monday, idx);
  if (offset === 0 && !/이번\s*주/.test(raw) && d < today) d = addDaysIso(d, 7); // 그냥 '월요일'이면 다가오는 월요일
  return d;
}

function addDaysIso(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 봇 DM 안내(정해진 말만 알아듣는다) */
export const DM_HELP_TEXT = [
  '안녕하세요! 이렇게 말해 주면 알아들어요 🙂',
  '• *내 업무* · *남은 거 뭐 있어?* → 내가 아직 안 끝낸 업무',
  '• *오늘* · *내일* · *모레* → 그날 팀 전체 할 일',
  '• *검수 완료* · *검수 끝났어* → 그 업무를 완료로 (여러 개면 골라요)',
  '• *연결 123456* → Team Task 계정 연결 (설정 → 슬랙 연결에서 코드 받기)',
  '• *해제* → 슬랙 연결 끊기',
  '업무 등록·수정은 채널에서 `/taskbot 할 일`, `/taskbot 수정` 으로 해 주세요.',
].join('\n');

export const HELP_TEXT = [
  '*이렇게 말해 보세요* (편하게 써도 알아들어요)',
  '• 보기: `/taskbot 내 업무` `/taskbot 이번 주` `/taskbot 금요일` `/taskbot 민지 할 일` `/taskbot 밀린 업무`',
  '• 출근: `/taskbot 내 출근` `/taskbot 1/2 근무자` `/taskbot 목요일 강남 민지 대신 승하`',
  '• 처리: `/taskbot 검수 완료` `/taskbot 1/2 업무에서 이현은 빼 줘`',
  '• 등록·수정·삭제: `/taskbot 금요일까지 검수` `/taskbot 수정 검수` `/taskbot 삭제 검수`',
  '• 처음 한 번: `/taskbot 연결 123456` (코드는 사이트 설정 → 슬랙 연결)',
].join('\n');

/**
 * parts: 창에 보이는 파트 줄 수(파트 추가·빼기 버튼으로 바뀐다).
 * taskId가 있으면 그 업무 수정. partIds[i]는 i번째 파트 줄의 원래 파트(체크 기록을 지키려고)
 */
export type ModalMeta = { channel: string; thread?: string; asRequest: boolean; parts?: number; taskId?: number; partIds?: number[] };
export const MAX_PARTS = 10;

/** 수정할 때 창에 미리 채울 내용 */
export type ModalInitial = Pick<TaskInput, 'title' | 'description' | 'kind' | 'startDate' | 'dueDate' | 'assigneeIds'> & {
  parts: { id?: number; title: string; assigneeId: number | null }[];
};

/** 업무 등록·수정 창. 등록은 명령어 뒤에 쓴 글자로 제목을 채우고, 수정은 그 업무 내용으로 채운다 */
export function buildTaskModal(opts: {
  title: string; today: string; members: { id: number; name: string }[]; me: number | null; meta: ModalMeta; initial?: ModalInitial;
}) {
  const options = opts.members.slice(0, 100).map((m) => ({ text: { type: 'plain_text', text: m.name.slice(0, 75) }, value: String(m.id) }));
  const opt = (id: number | null | undefined) => options.find((o) => o.value === String(id));
  const init = opts.initial;
  const editing = !!opts.meta.taskId;
  const who = init ? init.assigneeIds.map(opt).filter((o): o is NonNullable<typeof o> => !!o) : [opt(opts.me)].filter((o): o is NonNullable<typeof o> => !!o);
  const kindOpts = [
    { text: { type: 'plain_text', text: '날짜 업무 (그날 하는 일)' }, value: 'dated' },
    { text: { type: 'plain_text', text: '기간 업무 (마감일까지)' }, value: 'weekly' },
  ];
  const title = init?.title ?? opts.title;
  const nParts = Math.min(opts.meta.parts ?? 0, MAX_PARTS);
  return {
    type: 'modal',
    callback_id: editing ? 'task_edit' : 'task_create',
    private_metadata: JSON.stringify(opts.meta),
    title: { type: 'plain_text', text: editing ? (opts.meta.asRequest ? '수정 요청' : '업무 수정') : (opts.meta.asRequest ? '업무 요청' : '업무 등록') },
    submit: { type: 'plain_text', text: opts.meta.asRequest ? '요청 보내기' : editing ? '저장' : '등록' },
    close: { type: 'plain_text', text: '취소' },
    blocks: [
      ...(opts.meta.asRequest ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: editing ? '관리자가 승인하면 반영돼요.' : '관리자가 승인하면 업무에 추가돼요.' }] }] : []),
      {
        type: 'input', block_id: 'title', label: { type: 'plain_text', text: '할 일' },
        element: { type: 'plain_text_input', action_id: 'v', max_length: 100, ...(title ? { initial_value: title.slice(0, 100) } : {}) },
      },
      {
        type: 'input', block_id: 'who', optional: true, label: { type: 'plain_text', text: '담당' },
        element: { type: 'multi_static_select', action_id: 'v', placeholder: { type: 'plain_text', text: '담당자 고르기' }, options, ...(who.length ? { initial_options: who } : {}) },
      },
      {
        type: 'input', block_id: 'kind', label: { type: 'plain_text', text: '종류' },
        element: { type: 'radio_buttons', action_id: 'v', options: kindOpts, initial_option: init?.kind === 'weekly' ? kindOpts[1] : kindOpts[0] },
      },
      {
        type: 'input', block_id: 'date', label: { type: 'plain_text', text: '날짜 (기간 업무는 시작일)' },
        element: { type: 'datepicker', action_id: 'v', initial_date: init?.startDate ?? opts.today },
      },
      {
        type: 'input', block_id: 'due', optional: true, label: { type: 'plain_text', text: '마감일 (기간 업무만)' },
        element: { type: 'datepicker', action_id: 'v', ...(init?.dueDate ? { initial_date: init.dueDate } : {}) },
      },
      {
        type: 'input', block_id: 'desc', optional: true, label: { type: 'plain_text', text: '설명' },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: 2000, ...(init?.description ? { initial_value: init.description.slice(0, 2000) } : {}) },
      },
      // 파트: 나눠서 맡기기. 파트마다 이름과 담당 한 사람
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '*파트* (선택) · 일을 나눠서 맡길 때 파트마다 담당을 정해요. 파트가 있으면 파트를 다 끝내야 업무가 완료돼요.' }] },
      ...Array.from({ length: nParts }, (_, i) => {
        const p = init?.parts[i];
        const pw = opt(p?.assigneeId);
        return [
          {
            type: 'input', block_id: `part${i}`, optional: true, label: { type: 'plain_text', text: `파트 ${i + 1}` },
            element: { type: 'plain_text_input', action_id: 'v', max_length: 100, placeholder: { type: 'plain_text', text: '예: 교육청 DB' }, ...(p?.title ? { initial_value: p.title } : {}) },
          },
          {
            type: 'input', block_id: `partwho${i}`, optional: true, label: { type: 'plain_text', text: `파트 ${i + 1} 담당` },
            element: { type: 'static_select', action_id: 'v', placeholder: { type: 'plain_text', text: '담당 고르기' }, options, ...(pw ? { initial_option: pw } : {}) },
          },
        ];
      }).flat(),
      {
        type: 'actions', block_id: 'parts_ctl',
        elements: [
          ...(nParts < MAX_PARTS ? [{ type: 'button', action_id: 'add_part', text: { type: 'plain_text', text: '+ 파트 추가' } }] : []),
          ...(nParts > 0 ? [{ type: 'button', action_id: 'remove_part', text: { type: 'plain_text', text: '− 마지막 파트 빼기' } }] : []),
        ],
      },
    ],
  };
}

/** `/taskbot 수정`: 고칠 업무 고르기 창. 고르면 바로 수정 창으로 바뀐다 */
export function buildPickModal(items: { id: number; label: string }[], meta: { channel: string; mode?: 'edit' | 'delete' }) {
  const del = meta.mode === 'delete';
  return {
    type: 'modal', callback_id: 'task_pick', private_metadata: JSON.stringify(meta),
    title: { type: 'plain_text', text: del ? '지울 업무 고르기' : '고칠 업무 고르기' },
    close: { type: 'plain_text', text: '취소' },
    blocks: [
      { type: 'context', elements: [{ type: 'mrkdwn', text: del
        ? '고르면 지울지 한 번 더 물어봐요. `/taskbot 삭제 단어` 로 찾을 수도 있어요.'
        : '반복 없는 업무만 보여요. 반복 업무는 Team Task에서 고쳐 주세요. `/taskbot 수정 단어` 로 찾을 수도 있어요.' }] },
      {
        type: 'actions', block_id: 'pick',
        elements: [{
          type: 'static_select', action_id: 'pick_task', placeholder: { type: 'plain_text', text: '업무 고르기' },
          options: items.slice(0, 100).map((x) => ({ text: { type: 'plain_text', text: x.label.slice(0, 75) }, value: String(x.id) })),
        }],
      },
    ],
  };
}

/** 지우기 전에 한 번 더 묻는 창 */
export function buildDeleteConfirm(task: { id: number; title: string; label: string }, channel: string) {
  return {
    type: 'modal', callback_id: 'task_delete', private_metadata: JSON.stringify({ channel, taskId: task.id }),
    title: { type: 'plain_text', text: '업무 지우기' },
    submit: { type: 'plain_text', text: '삭제' },
    close: { type: 'plain_text', text: '취소' },
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `🗑️ *${esc(task.title)}* 업무를 지울까요?\n${esc(task.label)}\n지우면 Team Task 목록과 달력에서 사라져요.` } }],
  };
}

type ViewState = Record<string, Record<string, {
  value?: string | null; selected_date?: string | null; selected_option?: { value: string } | null; selected_options?: { value: string }[];
}>>;

/** 등록 창에서 받은 값을 업무 입력으로. 잘못된 칸은 errors로(슬랙이 그 칸 아래에 보여 준다) */
export function readTaskModal(state: ViewState, partIds: number[] = []): { input: TaskInput } | { errors: Record<string, string> } {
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
    id: partIds[i],
    title: (v(`part${i}`)?.value ?? '').trim(),
    who: Number(v(`partwho${i}`)?.selected_option?.value),
  })).filter((x) => x.title).map((x) => ({ ...(x.id ? { id: x.id } : {}), title: x.title, assigneeId: Number.isInteger(x.who) ? x.who : null }));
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
  /** 파트 목록(이름 · 담당 · 끝냈는지). id 와 key 가 있으면 파트마다 체크 버튼 */
  parts?: { id?: number; title: string; assignee: string | null; done: boolean }[];
  key?: string;
  /** 이름 → 슬랙 계정. 있으면 이름 대신 @멘션(그 사람에게 슬랙 알림이 간다) */
  mentions?: Record<string, string>;
}) {
  const name = (n: string) => (opts.mentions?.[n] ? `<@${opts.mentions[n]}>` : esc(n));
  const who = opts.assignees.length ? opts.assignees.map(name).join(', ') : '담당 없음';
  const head = opts.done ? `✅ ~${esc(opts.title)}~` : `📌 *${esc(opts.title)}*`;
  const canPart = !!opts.key && !!opts.parts?.length && opts.parts.every((x) => x.id);
  const actions = opts.hasParts
    ? [...(canPart ? partButtons(opts.taskId, opts.key!, opts.parts as PartLine[], 'm') : []),
      { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }]
    : opts.done
      ? [{ type: 'button', text: { type: 'plain_text', text: '되돌리기' }, action_id: 'task_undo', value: String(opts.taskId) },
        { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }]
      : [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: '완료' }, action_id: 'task_done', value: String(opts.taskId) },
        { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' }];
  return {
    text: `${opts.done ? '✅' : '📌'} ${opts.title}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${head}\n담당 ${who} · ${opts.when}` } },
      ...(opts.parts?.length ? [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: opts.parts.map((x) => `${x.done ? '✅' : '◻️'} ${x.done ? `~${esc(x.title)}~` : esc(x.title)} · ${x.assignee ? name(x.assignee) : '담당 없음'}`).join('\n'),
        },
      }] : []),
      {
        type: 'context', elements: [{
          type: 'mrkdwn',
          text: opts.done ? `${esc(opts.done.by)} 님이 ${opts.done.at}에 완료${opts.hasParts ? '(파트 모두 끝)' : ''} · ${esc(opts.createdBy)} 님이 등록` : `${esc(opts.createdBy)} 님이 업무로 등록했어요${opts.hasParts ? (canPart ? ' · 파트를 끝내면 아래 버튼을 눌러 주세요' : ' · 파트는 Team Task에서 체크해요') : ''}`,
        }],
      },
      { type: 'actions', elements: actions },
    ],
  };
}

export type PartLine = { id: number; title: string; assignee: string | null; done: boolean };

/** 파트마다 체크 버튼: value = 업무|날짜키|파트|어디서(m 업무 메시지, p 파트 창) */
export function partButtons(taskId: number, key: string, parts: PartLine[], src: 'm' | 'p') {
  return parts.slice(0, 24).map((x, i) => (x.done
    ? { type: 'button', text: { type: 'plain_text', text: `↩ ${x.title}`.slice(0, 70) }, action_id: `part_undo:${i}`, value: `${taskId}|${key}|${x.id}|${src}` }
    : { type: 'button', style: 'primary', text: { type: 'plain_text', text: `✓ ${x.title}`.slice(0, 70) }, action_id: `part_done:${i}`, value: `${taskId}|${key}|${x.id}|${src}` }));
}

/** 목록에서 [🧩 파트]를 누르면 뜨는 파트 체크 창 */
export function buildPartsMessage(opts: { taskId: number; key: string; title: string; when: string; parts: PartLine[]; siteUrl: string; mentions?: Record<string, string> }) {
  const name = (n: string) => (opts.mentions?.[n] ? `<@${opts.mentions[n]}>` : esc(n));
  const done = opts.parts.filter((x) => x.done).length;
  return {
    text: `${opts.title} 파트`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `🧩 *${esc(opts.title)}* · ${opts.when} · 파트 ${done}/${opts.parts.length} 끝\n${opts.parts.map((x) => `${x.done ? '✅' : '◻️'} ${x.done ? `~${esc(x.title)}~` : esc(x.title)} · ${x.assignee ? name(x.assignee) : '담당 없음'}`).join('\n')}` } },
      { type: 'actions', elements: partButtons(opts.taskId, opts.key, opts.parts, 'p') },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `끝낸 파트를 누르면 체크돼요. 파트를 다 끝내면 업무도 완료돼요 · <${opts.siteUrl}|Team Task 열기>` }] },
    ],
  };
}

/** 업무를 새로 맡은 사람에게 보내는 DM */
export function buildAssignedDM(opts: {
  taskId: number; title: string; when: string; by: string; myParts: string[]; canComplete: boolean; siteUrl: string;
}) {
  const parts = opts.myParts.length ? `\n맡은 파트: ${opts.myParts.map(esc).join(', ')}` : '';
  return {
    text: `📌 ${opts.title} 업무를 맡았어요`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `📌 *${esc(opts.title)}* 업무를 맡았어요\n${opts.when} · ${esc(opts.by)} 님이 배정${parts}` } },
      {
        type: 'actions', elements: [
          ...(opts.canComplete ? [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: '완료' }, action_id: 'task_done', value: String(opts.taskId) }] : []),
          { type: 'button', text: { type: 'plain_text', text: '열기' }, url: opts.siteUrl, action_id: 'task_open' },
        ],
      },
    ],
  };
}

/**
 * 업무 목록 한 줄(아침 채널 공유 · 저녁 DM). 줄마다 버튼: 완료 / 되돌리기(끝낸 것) / 열기(파트가 있는 것).
 * 버튼 값은 `목록종류|업무|회차`: 누르면 그 회차만 바꾸고 목록을 지금 상태로 다시 그린다
 */
export type ListItem = { taskId: number; key: string; title: string; who?: string[]; when?: string; due?: boolean; parts: number; done: boolean };
/** 'd' 내 남은 업무, 'm' 오늘 팀(+지난 업무), 'm@날짜' 그날 팀 할 일 */
export type ListKind = string;
const MAX_BLOCKS = 50;

export function buildTaskList(opts: {
  kind: ListKind; head: string; sub?: string; text: string; groups: { label: string; items: ListItem[] }[]; siteUrl: string; mentions?: Record<string, string>;
}) {
  const name = (n: string) => (opts.mentions?.[n] ? `<@${opts.mentions[n]}>` : esc(n));
  // 한 업무 = 굵은 제목 줄 + (담당이 있으면) 아래 들여 쓴 담당 줄
  const line = (x: ListItem) => {
    const meta = [x.due ? '*마감*' : '', x.when ?? '', x.parts ? `파트 ${x.parts}개` : ''].filter(Boolean).join(' · ');
    const t = x.done ? `✅  ~${esc(x.title)}~` : `▪️  *${esc(x.title)}*`;
    const who = x.who ? `\n        ${x.who.length ? x.who.map(name).join(', ') : '_담당 없음_'}` : '';
    return `${t}${meta ? `   ${meta}` : ''}${who}`;
  };
  // 버튼은 목록 바로 아래 왼쪽에, 업무 이름을 적어서 모은다(줄 옆 버튼은 슬랙이 오른쪽 끝에 놓아 누르기 힘들다).
  // 한 칸 안에서 action_id 가 겹치면 안 돼서 뒤에 번호를 붙인다(받는 쪽은 앞부분으로 구분)
  // 같은 이름 업무가 여럿일 때만 버튼에 날짜를 붙인다
  const titles = opts.groups.flatMap((g) => g.items.map((x) => x.title));
  const short = (x: ListItem) => `${x.title}${x.when && titles.filter((t) => t === x.title).length > 1 ? ` ${x.when}` : ''}`.slice(0, 60);
  const button = (x: ListItem, i: number) => (x.parts
    ? { type: 'button', text: { type: 'plain_text', text: `🧩 ${short(x)} 파트` }, action_id: `parts_open:${i}`, value: `${x.taskId}|${x.key}` }
    : x.done
      ? { type: 'button', text: { type: 'plain_text', text: `↩ ${short(x)} 되돌리기` }, action_id: `occ_undo:${i}`, value: `${opts.kind}|${x.taskId}|${x.key}` }
      : { type: 'button', style: 'primary', text: { type: 'plain_text', text: `✓ ${short(x)}` }, action_id: `occ_done:${i}`, value: `${opts.kind}|${x.taskId}|${x.key}` });
  const groups = opts.groups.filter((g) => g.items.length);
  const blocks: Record<string, unknown>[] = [{ type: 'section', text: { type: 'mrkdwn', text: opts.head } }];
  if (opts.sub) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: opts.sub }] });
  let n = 0;
  groups.forEach((g, gi) => {
    if (gi) blocks.push({ type: 'divider' });
    blocks.push(...chunk(`${g.label}\n\n${g.items.map(line).join('\n\n')}`, 2900).slice(0, 3).map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } })));
    // 버튼 줄(한 줄에 25개까지, 메시지 전체 칸 수 50개 제한 안에서)
    for (let i = 0; i < g.items.length && blocks.length < MAX_BLOCKS - 3; i += 25) {
      blocks.push({ type: 'actions', elements: g.items.slice(i, i + 25).map((x) => button(x, n++)) });
    }
  });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${groups.length ? '끝낸 업무는 위 버튼을 누르면 체크돼요 · ' : ''}<${opts.siteUrl}|Team Task 열기>` }] });
  return { text: opts.text, blocks };
}

/** 매일 저녁 알림: 아직 안 끝낸 업무(오늘 · 지난 업무) */
export function buildDigest(opts: { dateLabel: string; today: ListItem[]; past: ListItem[]; siteUrl: string }) {
  const n = opts.today.filter((x) => !x.done).length + opts.past.length;
  return buildTaskList({
    kind: 'd', siteUrl: opts.siteUrl,
    head: n ? `📋 *아직 안 끝낸 업무 ${n}개*` : '🎉 *남은 업무를 다 끝냈어요*',
    sub: `${opts.dateLabel} · 퇴근 전에 확인해 주세요`,
    text: n ? `📋 아직 안 끝낸 업무 ${n}개` : '🎉 남은 업무를 다 끝냈어요',
    groups: [{ label: `📌 *오늘 할 일*  ${opts.today.length}`, items: opts.today }, { label: `⏰ *지난 업무*  ${opts.past.length}  · 날짜가 지났어요`, items: opts.past }],
  });
}

/** 아침 채널 공유: 오늘 팀 전체 할 일 + 지난 업무(아직 안 끝낸 것). 담당은 @멘션(연결 안 한 사람은 이름) */
export function buildMorningPost(opts: {
  dateLabel: string; items: ListItem[]; past?: ListItem[]; siteUrl: string; mentions: Record<string, string>; kind?: ListKind;
}) {
  const past = opts.past ?? [];
  return buildTaskList({
    kind: opts.kind ?? 'm', siteUrl: opts.siteUrl, mentions: opts.mentions,
    head: `☀️ *${opts.dateLabel} 팀 업무*${opts.items.length || past.length ? '' : ' · 할 일 없음'}`,
    sub: `오늘 할 일 *${opts.items.length}개*${past.length ? ` · 지난 업무 *${past.length}개*` : ''}`,
    text: `☀️ 오늘 할 일 ${opts.items.length}개${past.length ? ` · 지난 업무 ${past.length}개` : ''} · ${opts.dateLabel}`,
    groups: [
      { label: `📌 *오늘 할 일*  ${opts.items.length}`, items: opts.items },
      { label: `⏰ *지난 업무*  ${past.length}  · 날짜가 지났는데 아직 안 끝났어요`, items: past },
    ],
  });
}

function chunk(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const l of text.split('\n')) {
    if (cur && cur.length + l.length + 1 > max) { out.push(cur); cur = ''; }
    cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) out.push(cur);
  return out;
}

/** 슬랙 글자에서 특별한 뜻이 있는 < > & 를 그대로 보이게 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
