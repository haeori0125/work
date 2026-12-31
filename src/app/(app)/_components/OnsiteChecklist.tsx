'use client';

import { useEffect, useOptimistic, useRef, useState, useTransition } from 'react';
import { addOnsiteItemAction, deleteOnsiteItemAction, reorderOnsiteItemsAction, setOnsiteItemDoneAction, updateOnsiteItemAction } from '@/app/actions/onsite';
import type { OnsiteItem, Slot } from '@/lib/onsite-shared';
import { ITEM_TAGS } from '@/lib/onsite-shared';
import { MiniAvatar } from '@/app/_ui/AvatarContext';
import { useToast } from '@/app/_ui/Toast';



type Props = {
  date: string; slot: Slot; items: OnsiteItem[];
  /** 체크할 수 있는지(관리자 또는 그날 출근하는 사람) */
  canCheck: boolean;
  /** 관리자 편집: 항목 추가·삭제 */
  editing?: boolean;
  compact?: boolean;
  /** 누구나 할 일을 더할 수 있게 '+ 할 일 추가'를 보여 줌 */
  canAdd?: boolean;
  /** 오늘 패널: 업무 줄과 같은 모양(큰 원, 체크한 사람 태그) */
  rows?: boolean;
};

/** 현장 강의 하위 업무: 과제 배부·시험. 그날 출근한 사람이 체크 */
export function OnsiteChecklist({ date, slot, items, canCheck, editing = false, compact = false, canAdd = false, rows = false }: Props) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [tag, setTag] = useState<string>(ITEM_TAGS[0]);
  // '직접 입력'을 고르면 종류를 손으로 적는다
  const [ownTag, setOwnTag] = useState<string | null>(null);
  const tagValue = ownTag !== null ? ownTag.trim() : tag;
  const [text, setText] = useState('');
  // 할 일을 누르면 수정·삭제·취소 메뉴, 수정은 그 줄에서 바로 고친다
  const [menu, setMenu] = useState<number | null>(null);
  const [edit, setEdit] = useState<{ id: number; text: string; tag: string } | null>(null);
  const saveEdit = () => {
    if (!edit) return;
    const it = items.find((x) => x.id === edit.id);
    const e = edit; setEdit(null);
    if (!e.text.trim() || (it && it.text === e.text.trim() && (it.tag ?? '') === e.tag.trim())) return;
    run(() => updateOnsiteItemAction(e.id, { text: e.text, tag: e.tag || null }), '고쳤습니다');
  };
  const toast = useToast();
  // 체크는 누르자마자 바뀌고 저장은 뒤에서
  const [optDone, setOptDone] = useOptimistic<Record<number, boolean>, [number, boolean]>({}, (m, [id, v]) => ({ ...m, [id]: v }));
  const [, startCheck] = useTransition();
  const toggle = (id: number, v: boolean) => startCheck(async () => {
    setOptDone([id, v]);
    const res = await setOnsiteItemDoneAction(id, v);
    setError(res && 'error' in res && res.error ? res.error : null);
  });
  const run = (fn: () => Promise<{ error?: string } | null | undefined | void>, ok?: string) => start(async () => {
    const res = (await fn()) || null;
    setError(res && 'error' in res && res.error ? res.error : null);
    if (!(res && 'error' in res && res.error) && ok) toast(ok);
  });
  // 꾹 눌러(0.4초) 끌어서 순서 바꾸기
  const [order, setOrder] = useState<number[] | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const press = useRef<{ id: number; x: number; y: number; t: ReturnType<typeof setTimeout> } | null>(null);
  const dragged = useRef(false);
  const listRef = useRef<HTMLUListElement>(null);
  // 추가는 누르자마자 목록에 보이고 저장은 뒤에서
  const [optAdded, addOpt] = useOptimistic<OnsiteItem[], OnsiteItem>([], (m, x) => [...m, x]);
  const base = order ? order.map((id) => items.find((x) => x.id === id)).filter((x): x is OnsiteItem => !!x) : items;
  const shown = [...base, ...optAdded];
  useEffect(() => {
    if (dragId === null) return;
    const stopScroll = (e: TouchEvent) => e.preventDefault();
    const move = (e: PointerEvent) => {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest('li[data-id]') as HTMLElement | null;
      if (!el || !listRef.current?.contains(el)) return;
      const over = Number(el.dataset.id);
      if (over === dragId) return;
      setOrder((cur) => {
        const ids = cur ?? items.map((x) => x.id);
        const from = ids.indexOf(dragId), to = ids.indexOf(over);
        if (from < 0 || to < 0) return cur;
        const next = [...ids]; next.splice(from, 1); next.splice(to, 0, dragId);
        return next;
      });
    };
    const up = () => {
      setDragId(null);
      setOrder((cur) => {
        if (cur && cur.join() !== items.map((x) => x.id).join()) run(() => reorderOnsiteItemsAction(cur));
        return cur;
      });
    };
    document.addEventListener('touchmove', stopScroll, { passive: false });
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      document.removeEventListener('touchmove', stopScroll);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragId]);
  // 서버에서 새 목록이 오면 임시 순서는 버린다
  const itemsKey = items.map((x) => x.id).join();
  const [seenKey, setSeenKey] = useState(itemsKey);
  if (seenKey !== itemsKey) { setSeenKey(itemsKey); setOrder(null); }
  const pressStart = (id: number) => (e: React.PointerEvent) => {
    if (edit || e.button > 0) return;
    const t = setTimeout(() => { dragged.current = true; setMenu(null); setDragId(id); navigator.vibrate?.(15); }, 400);
    press.current = { id, x: e.clientX, y: e.clientY, t };
  };
  const pressMove = (e: React.PointerEvent) => {
    const p0 = press.current;
    if (p0 && dragId === null && Math.hypot(e.clientX - p0.x, e.clientY - p0.y) > 8) { clearTimeout(p0.t); press.current = null; }
  };
  const pressEnd = () => { if (press.current) clearTimeout(press.current.t); press.current = null; };
  if (!items.length && !editing && !canAdd) return null;
  const showForm = editing || adding;
  return (
    <div className={`osc${compact ? ' compact' : ''}${rows ? ' rows' : ''}`}>
      <ul className={`osc-list${dragId !== null ? ' sorting' : ''}`} ref={listRef}>
        {shown.map((x) => { const isDone = optDone[x.id] ?? !!x.done; return (
          <li key={x.id} data-id={x.id} className={`${isDone ? 'done' : ''}${dragId === x.id ? ' dragging' : ''}${x.id < 0 ? ' saving' : ''}`.trim() || undefined}
            onPointerDown={pressStart(x.id)} onPointerMove={pressMove} onPointerUp={pressEnd} onPointerCancel={pressEnd}
            onContextMenu={(e) => e.preventDefault()}>
            <button type="button" className={`check${compact ? ' small' : ''}${isDone ? ' done' : ''}`} disabled={!canCheck}
              aria-pressed={isDone} aria-label={`${x.kind === 'test' ? '시험 ' : ''}${x.text} ${isDone ? '완료 취소' : '완료'}`}
              title={canCheck ? (isDone ? `${x.done?.by ?? ''} 완료 · 누르면 취소` : '완료로 체크') : '그날 출근하는 사람만 체크할 수 있어요'}
              onClick={() => toggle(x.id, !isDone)} />
            {edit?.id !== x.id && (x.tag ?? (x.kind === 'test' ? '단어 시험' : null)) && <span className={`osc-tag${x.kind === 'test' || x.tag === '단어 시험' ? ' test' : ''}`}>{x.tag ?? '단어 시험'}</span>}
            {edit?.id === x.id ? (
              <form className="osc-edit" onSubmit={(ev) => { ev.preventDefault(); saveEdit(); }}>
                <input className="osc-edit-tag" value={edit.tag} onChange={(ev) => setEdit({ ...edit, tag: ev.target.value })} maxLength={8} placeholder="종류" aria-label="종류" />
                <input value={edit.text} onChange={(ev) => setEdit({ ...edit, text: ev.target.value })} maxLength={100} aria-label="할 일 내용" autoFocus />
                <button className="btn small" disabled={pending || !edit.text.trim()}>저장</button>
                <button type="button" className="os-x" aria-label="고치기 취소" title="취소" onClick={() => setEdit(null)}>✕</button>
              </form>
            ) : (
              <>
                <button type="button" className="osc-t" title={x.text} aria-haspopup="menu" aria-expanded={menu === x.id} onClick={() => { if (dragged.current) { dragged.current = false; return; } setMenu(menu === x.id ? null : x.id); }}>{x.text}</button>
                {isDone && x.done?.by && (rows
                  ? <span className="osc-by" title={`${x.done.by} 완료`}><MiniAvatar name={x.done.by} size={16} />{x.done.by}</span>
                  : !compact && <span className="muted osc-by">{x.done.by}</span>)}
              </>
            )}
            {menu === x.id && !edit && dragId === null && (
              <span className="osc-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMenu(null); setEdit({ id: x.id, text: x.text, tag: x.tag ?? (x.kind === 'test' ? '단어 시험' : '') }); }}>수정</button>
                <button type="button" role="menuitem" className="danger" disabled={pending} onClick={() => { setMenu(null); if (confirm(`'${x.text}'을(를) 지울까요?`)) run(() => deleteOnsiteItemAction(x.id), '지웠습니다'); }}>삭제</button>
                <button type="button" role="menuitem" onClick={() => setMenu(null)}>취소</button>
              </span>
            )}
          </li>
        ); })}
      </ul>
      {showForm ? (
        <form className="osc-add" onSubmit={(e) => { e.preventDefault(); if (!text.trim()) return; const t = text.trim(), tg = tagValue || null; setText('');
          start(async () => {
            addOpt({ id: -Date.now(), kind: tg === '단어 시험' ? 'test' : 'task', tag: tg, text: t, done: null });
            const res = await addOnsiteItemAction({ date, slot, kind: 'task', text: t, tag: tg });
            setError(res && 'error' in res && res.error ? res.error : null);
          }); }}>
          {ownTag === null ? (
            <select value={tag} aria-label="종류" onChange={(e) => { if (e.target.value === '__own') setOwnTag(''); else setTag(e.target.value); }}>
              {ITEM_TAGS.map((t) => <option key={t} value={t}>{t}</option>)}
              <option value="__own">직접 입력</option>
            </select>
          ) : (
            <span className="osc-own">
              <input value={ownTag} onChange={(e) => setOwnTag(e.target.value)} placeholder="종류" maxLength={8} aria-label="종류 직접 입력" autoFocus />
              <button type="button" className="os-x" aria-label="종류 목록으로" title="목록에서 고르기" onClick={() => setOwnTag(null)}>✕</button>
            </span>
          )}
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="할 일 추가" maxLength={100} aria-label="할 일 내용" autoFocus={adding} />
          <button className="btn small" disabled={!text.trim()}>추가</button>
          {adding && !editing && <button type="button" className="os-x" aria-label="닫기" title="닫기" onClick={() => { setAdding(false); setText(''); }}>✕</button>}
        </form>
      ) : canAdd && (
        <button type="button" className="osc-more" onClick={() => setAdding(true)}>+ 할 일 추가</button>
      )}
      {error && <p className="msg error">{error}</p>}
    </div>
  );
}
