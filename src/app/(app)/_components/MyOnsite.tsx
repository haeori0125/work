'use client';

import Link from 'next/link';
import type { DayLecture } from '@/lib/onsite-shared';
import { SLOT_INFO } from '@/lib/onsite-shared';
import { OnsiteChecklist } from './OnsiteChecklist';

/** 홈(오늘·위클리): 그날 내가 출근하는 현장 강의와 그 아래 할 일(과제·시험) */
export function MyOnsite({ date, lectures, compact = false }: { date: string; lectures: DayLecture[]; compact?: boolean }) {
  if (!lectures.length) return null;
  return (
    <div className={`my-onsite${compact ? ' compact' : ''}`}>
      {lectures.map((l) => (
        <div key={l.lectureId} className="mo-lec">
          <Link href="/onsite" className="mo-head" title={`${l.title} ${SLOT_INFO[l.slot].label} ${SLOT_INFO[l.slot].time}`}>
            <b>{l.title}</b><span className="mo-slot">{SLOT_INFO[l.slot].label}</span>
            {l.items.length > 0 && <span className="mo-count">{l.items.filter((x) => x.done).length}/{l.items.length}</span>}
          </Link>
          <OnsiteChecklist date={date} slot={l.slot} items={l.items} canCheck compact={compact} />
        </div>
      ))}
    </div>
  );
}
