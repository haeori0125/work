'use client';

import { useState } from 'react';
import type { DayLecture } from '@/lib/onsite-shared';
import { SLOT_INFO } from '@/lib/onsite-shared';
import { OnsiteChecklist } from './OnsiteChecklist';

/**
 * 홈(오늘·위클리): 그날 내가 출근하는 현장 강의와 그 아래 할 일.
 * 강의 칩만 보이고, 누르면 할 일이 펼쳐진다.
 */
export function MyOnsite({ date, lectures, compact = false, me }: { date: string; lectures: DayLecture[]; compact?: boolean; me?: { id: number; role: string } }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!lectures.length) return null;
  return (
    <div className={`my-onsite${compact ? ' compact' : ''}`}>
      {lectures.map((l) => {
        const done = l.items.filter((x) => x.done).length;
        const label = `${l.title} ${SLOT_INFO[l.slot].label} ${SLOT_INFO[l.slot].time}`;
        const isOpen = open === l.lectureId;
        return (
          <div key={l.lectureId} className={`mo-lec${isOpen ? ' open' : ''}`}>
            {compact
              ? (
                // 먼슬리 달력의 현장 칩과 같은 모양. 누르면 할 일이 펼쳐진다
                <button type="button" className="mc-onsite mo-chip" aria-expanded={isOpen} title={label} onClick={() => setOpen(isOpen ? null : l.lectureId)}>
                  <span className="mc-pin" aria-hidden>현장</span>
                  <span className="mc-t">{l.title}</span>
                  {l.items.length > 0 && <span className={`mo-count${done === l.items.length ? ' all' : ''}`}>{done}/{l.items.length}</span>}
                </button>
              )
              : (
                // 오늘: 눌러서 할 일을 접었다 폈다
                <button type="button" className="mc-onsite mo-chip" aria-expanded={isOpen} title={label} onClick={() => setOpen(isOpen ? null : l.lectureId)}>
                  <span className="mc-pin" aria-hidden>현장</span>
                  <span className="mc-t">{l.title}</span>
                  <span className="mo-slot">{SLOT_INFO[l.slot].label}</span>
                  {l.items.length > 0 && <span className={`mo-count${done === l.items.length ? ' all' : ''}`}>{done}/{l.items.length}</span>}
                  <span className="mo-caret" aria-hidden>›</span>
                </button>
              )}
            {/* 펼칠 때도 접을 때도 부드럽게(높이 0 ↔ 내용 높이) */}
            <div className="mo-body" aria-hidden={!isOpen} inert={!isOpen}>
              <div><OnsiteChecklist date={date} slot={l.slot} items={l.items} canCheck={!me || me.role === 'admin' || l.staff.some((p) => p.id === me.id)} compact={compact} canAdd rows={!compact} /></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
