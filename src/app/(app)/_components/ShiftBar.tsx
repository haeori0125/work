'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { endShiftAction } from '@/app/actions/attendance';
import { MiniAvatar } from '@/app/_ui/AvatarContext';

/** 조교실(학생 관리) 사이트 */
const STUDENTS_URL = 'https://sunduck-studyhub.vercel.app/admin';

type Props = { name: string; dateLabel: string; firstIn: string | null; working: boolean };

export function ShiftBar({ name, dateLabel, firstIn, working }: Props) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const leaving = useRef(false);
  // 출근 중에 PC에서 창·탭을 닫으려 하면 브라우저 기본 확인창(문구는 브라우저가 정함)
  useEffect(() => {
    if (!working || !window.matchMedia('(pointer: fine)').matches) return;
    const warn = (e: BeforeUnloadEvent) => { if (leaving.current) return; e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [working]);
  const out = () => start(async () => {
    leaving.current = true;
    const res = await endShiftAction();
    if (res?.error) { leaving.current = false; setError(res.error); setAsking(false); }
  });
  return (
    <div className="shift">
      <span className="who"><MiniAvatar name={name} size={26} />{name}</span>
      <span className={working ? 'pill' : 'pill off'}>{working ? '근무 중' : '근무 기록 없음'}</span>
      <span className="st">{dateLabel}{firstIn && <span className="st-in">출근 <b>{firstIn}</b></span>}</span>
      <div className="out-area">
        {error && <span className="badge warn">{error}</span>}
        {asking ? (
          <>
            <span className="out-q">퇴근할까요? 퇴근하면 로그아웃됩니다.</span>
            <button type="button" className="out-btn ghost" onClick={() => setAsking(false)} disabled={pending}>취소</button>
            <button type="button" className="out-btn" onClick={out} disabled={pending}>{pending ? '퇴근 중…' : '퇴근'}</button>
          </>
        ) : (
          <>
            <a className="out-btn link-btn" href={STUDENTS_URL} target="_blank" rel="noopener noreferrer" title="조교실 (새 탭)" aria-label="조교실">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/emoji/laptop.png" alt="" width={26} height={26} />
            </a>
            {working && <button type="button" className="out-btn" onClick={() => setAsking(true)}>퇴근하기</button>}
          </>
        )}
      </div>
    </div>
  );
}
