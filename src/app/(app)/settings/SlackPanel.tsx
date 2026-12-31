'use client';

import { useState, useTransition } from 'react';
import { createSlackCodeAction, unlinkSlackAction } from '@/app/actions/slack';
import { useToast } from '@/app/_ui/Toast';

/** 설정 → 슬랙 연결: 코드를 받아 슬랙에 `@taskbot 연결 코드` 를 보내면 연결된다(`/taskbot 연결 코드` 도 된다) */
export function SlackPanel({ linked }: { linked: boolean }) {
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const toast = useToast();
  const line = code ? `@taskbot 연결 ${code}` : '';
  return (
    <section className="panel set-card set-slack" aria-labelledby="h-slack">
      <h2 id="h-slack">슬랙 연결</h2>
      {linked ? (
        <div className="slack-row">
          <span className="slack-ok">✅ 슬랙 계정과 연결돼 있어요</span>
          <button type="button" className="btn small" disabled={pending}
            onClick={() => { if (confirm('슬랙 연결을 끊을까요?')) start(async () => { await unlinkSlackAction(); toast('연결을 끊었어요'); }); }}>연결 해제</button>
        </div>
      ) : (
        <>
          <p className="muted" style={{ margin: 0 }}>연결하면 슬랙에서 <code>@taskbot</code> 으로 업무를 묻고 등록하고, 출근 일정과 남은 업무를 DM으로 받을 수 있어요.</p>
          {code ? (
            <div className="slack-code">
              <p style={{ margin: 0 }}>아래 문장을 복사해서 슬랙 채널에 보내세요. <span className="muted">(10분 안에 · 한 번만 쓸 수 있어요)</span></p>
              <div className="slack-line">
                <code>{line}</code>
                <button type="button" className="btn small" onClick={() => { void navigator.clipboard?.writeText(line); toast('복사했어요'); }}>복사</button>
              </div>
              <p className="muted" style={{ margin: 0 }}>입력한 뒤 이 화면을 새로고침하면 &lsquo;연결돼 있어요&rsquo;로 바뀌어요.</p>
            </div>
          ) : (
            <button type="button" className="btn primary" disabled={pending} style={{ alignSelf: 'flex-start' }}
              onClick={() => start(async () => {
                const res = await createSlackCodeAction();
                if ('error' in res) setError(res.error); else { setError(null); setCode(res.code); }
              })}>{pending ? '만드는 중…' : '연결 코드 받기'}</button>
          )}
          {error && <p className="msg error">{error}</p>}
        </>
      )}
    </section>
  );
}
