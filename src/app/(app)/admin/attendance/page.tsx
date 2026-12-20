import { getDb } from '@/db';
import Link from 'next/link';
import { listDays } from '@/lib/attendance';
import { monthRange, shiftMonth } from '@/lib/month';
import { formatDateLabel, formatDuration, formatKstTime, kstDate } from '@/lib/time';
import { requireAdmin } from '@/server/session';
import { listActiveMembers } from '@/lib/members';
import { getPrefs } from '@/lib/prefs';
import { MemberFilter } from './MemberFilter';
import { DayRows } from './DayRows';

export default async function AdminAttendancePage({ searchParams }: { searchParams: Promise<{ month?: string; who?: string }> }) {
  const admin = await requireAdmin();
  const now = new Date();
  const sp = await searchParams;
  const today = kstDate(now);
  // 달 단위로 본다: ?month=YYYY-MM (없거나 틀리면 이번 달)
  const thisMonth = today.slice(0, 7);
  const month = sp.month && monthRange(sp.month) ? sp.month : thisMonth;
  const { from, to } = monthRange(month)!;
  const link = (m: string) => {
    const q = new URLSearchParams();
    if (m !== thisMonth) q.set('month', m);
    if (sp.who !== undefined) q.set('who', sp.who);
    return q.size ? `/admin/attendance?${q}` : '/admin/attendance';
  };
  const db = await getDb();
  const [all, members, prefs] = await Promise.all([listDays(db, { from, to, now }), listActiveMembers(db), getPrefs(db, admin.id)]);
  // 주소에 who가 없으면 계정에 저장한 필터, 있으면(빈 값 = 전체) 그대로
  const who = sp.who === undefined ? prefs.attendanceFilter ?? [] : sp.who.split(',').map((s) => s.trim()).filter(Boolean);
  // 최근 것이 위로: 날짜 내림차순, 같은 날은 마지막 출근이 늦은 사람부터, 구간도 늦은 것부터
  const last = (d: (typeof all)[number]) => Math.max(...d.segments.map((s) => s.clockIn.getTime()));
  const days = all.filter((d) => !who.length || who.includes(d.userName))
    .sort((a, b) => b.date.localeCompare(a.date) || last(b) - last(a));
  const names = [...new Set([...members.map((m) => m.name), ...all.map((d) => d.userName)])];
  return (
    <section className="panel">
      <div className="panel-head"><h2>출퇴근 기록</h2><span className="count" style={{ fontSize: 14 }}>{days.length}건</span><MemberFilter members={names} selected={who} saved={prefs.attendanceFilter ?? []} /></div>
      <div className="panel-body stack">
        <div className="nav-group">
          <div className="week-nav">
            <Link className="arrow" href={link(shiftMonth(month, -1))} scroll={false} aria-label="지난달">‹</Link>
            <span className="sub">{month.slice(0, 4)}년 {Number(month.slice(5))}월</span>
            <Link className="arrow" href={link(shiftMonth(month, 1))} scroll={false} aria-label="다음 달">›</Link>
          </div>
          {month !== thisMonth && <Link className="btn small soft" href={link(thisMonth)} scroll={false}>이번 달</Link>}
        </div>
        {days.length === 0 ? <p className="muted">기록이 없습니다</p> : (
          <div className="table-wrap">
            <table className="seg-table">
              <thead><tr><th>날짜</th><th>이름</th><th>구간</th><th>출근</th><th>퇴근</th><th>하루 합계</th><th></th></tr></thead>
              <tbody>
                {days.map((d) => (
                  <DayRows
                    key={`${d.userName}-${d.date}`}
                    dateLabel={formatDateLabel(d.date)} name={d.userName} count={d.segments.length}
                    missing={d.state === 'missing'} working={d.state === 'working'}
                    dayTotal={d.state === 'missing' ? '퇴근 미기록' : formatDuration(d.totalMs)}
                    rows={d.segments.map((s, i) => ({
                      key: `${s.id}-${s.clockIn.getTime()}-${s.clockOut?.getTime() ?? 0}`, id: s.id, index: i,
                      clockIn: formatKstTime(s.clockIn), clockOut: s.clockOut ? formatKstTime(s.clockOut) : '', edited: s.edited,
                    })).reverse()}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted">하루에 여러 번 출퇴근한 경우 최근 구간만 보이고, ‘구간 n개’를 누르면 나머지가 펼쳐집니다. 퇴근 칸을 비우고 저장하면 퇴근 기록이 지워집니다. 수정하면 이전 값이 기록으로 남고, 삭제하면 그 구간과 수정 기록이 함께 지워집니다.</p>
      </div>
    </section>
  );
}
