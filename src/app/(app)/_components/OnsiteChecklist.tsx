'use client';

import { useState, useTransition } from 'react';
import { addOnsiteItemAction, deleteOnsiteItemAction, setOnsiteItemDoneAction } from '@/app/actions/onsite';
import type { OnsiteItem, Slot } from '@/lib/onsite-shared';
import { useToast } from '@/app/_ui/Toast';

type Props = {
  date: string; slot: Slot; items: OnsiteItem[];
  /** 체크할 수 있는지(관리자 또는 그날 출근하는 사람) */
  canCheck: boolean;
  /** 관리자 편집: 항목 추가·삭제 */
  editing?: boolean;
  compact?: boolean;
};

/** 현장 강의 하위 업무: 과제 배부·시험. 그날 출근한 사람이 체크 */
export function OnsiteChecklist({ date, slot, items, canCheck, editing = false, compact = false }: Props) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<'task' | 'test'>('task');
  const [text, setText] = useState('');
  const toast = useToast();
  const run = (fn: () => Promise<{ error?: string } | null | undefined | void>, ok?: string) => start(async () => {
    const res = (await fn()) || null;
    setError(res && 'error' in res && res.error ? res.error : null);
    if (!(res && 'error' in res && res.error) && ok) toast(ok);
  });
  if (!items.length && !editing) return null;
  const left = items.filter((x) => !x.done).length;
  return (
    <div className={`osc${compact ? ' compact' : ''}`}>
      {!compact && items.length > 0 && <div className="osc-head"><span>할 일</span><span className="muted">{left ? `${left}개 남음` : '다 했어요 ✓'}</span></div>}
      <ul className="osc-list">
        {items.map((x) => (
          <li key={x.id} className={x.done ? 'done' : undefined}>
            <button type="button" className={`osc-check${x.done ? ' on' : ''}`} disabled={!canCheck || pending}
              aria-pressed={!!x.done} aria-label={`${x.kind === 'test' ? '시험 ' : ''}${x.text} ${x.done ? '완료 취소' : '완료'}`}
              title={canCheck ? (x.done ? `${x.done.by ?? ''} 완료 · 누르면 취소` : '완료로 체크') : '그날 출근하는 사람만 체크할 수 있어요'}
              onClick={() => run(() => setOnsiteItemDoneAction(x.id, !x.done))}>{x.done ? '✓' : ''}</button>
            {x.kind === 'test' && <span className="osc-test">시험</span>}
            <span className="osc-t">{x.text}</span>
            {x.done?.by && !compact && <span className="muted osc-by">{x.done.by}</span>}
            {editing && <button type="button" className="os-x" disabled={pending} aria-label={`${x.text} 지우기`} title="지우기"
              onClick={() => { if (confirm(`'${x.text}'을(를) 지울까요?`)) run(() => deleteOnsiteItemAction(x.id), '지웠습니다'); }}>✕</button>}
          </li>
        ))}
      </ul>
      {editing && (
        <form className="osc-add" onSubmit={(e) => { e.preventDefault(); if (!text.trim()) return; run(() => addOnsiteItemAction({ date, slot, kind, text }), '추가했습니다'); setText(''); }}>
          <select value={kind} onChange={(e) => setKind(e.target.value as 'task' | 'test')} aria-label="종류">
            <option value="task">과제</option><option value="test">시험</option>
          </select>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="예: HUMAN 1호 - WEEK ① · 기초 1-150" maxLength={100} aria-label="할 일 내용" />
          <button className="btn small" disabled={pending || !text.trim()}>추가</button>
        </form>
      )}
      {error && <p className="msg error">{error}</p>}
    </div>
  );
}
