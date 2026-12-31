import Link from 'next/link';
import { PlusIcon } from '@/app/_ui/icons';
import type { OccurrenceView } from '@/lib/view';
import { RequestTask, type MyRequest } from './RequestTask';
import { TaskItem } from './TaskItem';
import type { DayLecture } from '@/lib/onsite-shared';
import { MyOnsite } from './MyOnsite';

type Props = {
  dateLabel: string;
  past: OccurrenceView[];
  today: OccurrenceView[];
  me: { id: number; role: 'member' | 'admin' };
  myRequests: MyRequest[];
  members: { id: number; name: string }[];
  todayDate: string;
  /** 오늘 내가 출근하는 현장 강의 */
  onsite?: DayLecture[];
};

export function TodayPanel({ dateLabel, past, today, me, myRequests, members, todayDate, onsite = [] }: Props) {
  const left = today.filter((o) => o.status !== 'done').length;
  const doing = today.filter((o) => o.status === 'doing').length;
  return (
    <section className="panel p-today" aria-label="오늘">
      <div className="panel-head">
        <h2>오늘</h2><span className="sub">{dateLabel}</span>
      </div>
      <div className="tiles">
        <div className="tile"><span className="dot" style={{ background: 'var(--accent)' }} /><span className="l">남은 일</span><span className="n">{left}</span></div>
        <div className="tile"><span className="dot" style={{ background: 'var(--doing)' }} /><span className="l">진행 중</span><span className="n">{doing}</span></div>
        <div className="tile"><span className="dot" style={{ background: 'var(--red)' }} /><span className="l">지난 업무</span><span className="n">{past.length}</span></div>
      </div>
      {past.length > 0 && (
        <section aria-label="지난 업무">
          <div className="group-label warn">지난 업무</div>
          <ul className="rows">{past.map((o) => <TaskItem key={`${o.taskId}-${o.occurrenceKey}`} occ={o} me={me} showDate />)}</ul>
        </section>
      )}
      {onsite.length > 0 && (
        <section aria-label="오늘 현장 강의">
          <div className="group-label">오늘 현장 강의</div>
          <MyOnsite date={todayDate} lectures={onsite} />
        </section>
      )}
      <section aria-label="오늘 업무">
        <div className="group-label">오늘 할 일</div>
        {today.length === 0 ? <p className="empty">오늘 업무가 없습니다</p> : (
          <ul className="rows">{today.map((o) => <TaskItem key={`${o.taskId}-${o.occurrenceKey}`} occ={o} me={me} />)}</ul>
        )}
      </section>
      {me.role === 'admin'
        ? <Link className="add-link" href="/admin/tasks"><span aria-hidden><PlusIcon size={10} /></span>새로운 할 일</Link>
        : <RequestTask mine={myRequests} today={todayDate} members={members} />}
    </section>
  );
}
