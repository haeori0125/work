'use client';

import { useOptimistic, useState, useTransition } from 'react';
import { setStatusAction } from '@/app/actions/tasks';
import { RichLine } from '@/app/_ui/RichText';
import type { OccurrenceView } from '@/lib/view';
import { CheckCircle, NEXT_STATUS } from './CheckCircle';
import { TaskDialog } from './TaskDialog';
import { AssigneeTag, PartsTag, StatusTag } from './TaskTags';

type Props = { occ: OccurrenceView; me: { id: number; role: 'member' | 'admin' }; showDate?: boolean };

export function TaskItem({ occ, me, showDate }: Props) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // 누르자마자 원이 바뀌고, 저장은 뒤에서(실패하면 원래대로 돌아감)
  const [status, setOptimistic] = useOptimistic(occ.status);
  const hasParts = occ.parts.length > 0;
  // 파트가 있으면 원을 눌러도 팝업에서 파트를 체크한다
  const cycle = () => hasParts ? setOpen(true) : start(async () => {
    const next = NEXT_STATUS[status];
    setOptimistic(next);
    const res = await setStatusAction(occ.taskId, occ.occurrenceKey, next);
    setError(res?.error ?? null);
  });

  return (
    <li className={`task-row ${status}`}>
      <CheckCircle status={status} title={hasParts ? `${occ.title} (파트 보기)` : occ.title} onCycle={cycle} disabled={pending} />
      <div>
        <button type="button" className="task-title as-link" onClick={() => setOpen(true)}>{occ.title}</button>
        {occ.description && <RichLine className="task-desc" text={occ.description} />}
        <div className="meta tags">
          {/* 지난 업무: 날짜 업무는 그 날짜, 기간 업무는 마감일을 빨간 태그 하나로 */}
          {showDate && <span className="tag date">{occ.dueLabel ?? occ.dateLabel}</span>}
          {occ.overdue && !showDate && <span className="tag date">마감 지남</span>}
          <AssigneeTag names={occ.assignees} />
          {occ.dueLabel && !occ.overdue && <span className="tag line">{occ.dueLabel}</span>}
          {occ.repeatLabel && <span className="tag line">↻ {occ.repeatLabel}</span>}
          <PartsTag status={occ.status} label={occ.partsLabel} doneBy={occ.parts.map((x) => x.by)} />
          <StatusTag status={occ.status} by={occ.lastBy} at={occ.lastAt} className="last-change" />
          {occ.commentCount > 0 && (
            <button type="button" className="tag line memo-n" onClick={() => setOpen(true)}>메모 {occ.commentCount}</button>
          )}
        </div>
        {error && <p className="msg error" style={{ marginTop: 6 }}>{error}</p>}
      </div>
      {open && <TaskDialog occ={occ} me={me} onClose={() => setOpen(false)} />}
    </li>
  );
}
