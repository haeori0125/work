import { describe, expect, it } from 'vitest';
import { geminiFromEnv, readIntent } from '@/lib/gemini';

describe('gemini', () => {
  it('keeps only usable values from the answer', () => {
    expect(readIntent('{"intent":"create","title":" 검수 ","assignees":["민지",3],"kind":"weekly","date":"2026-12-24","due":"금요일"}'))
      .toMatchObject({ intent: 'create', title: '검수', assignees: ['민지'], kind: 'weekly', date: '2026-12-24', due: undefined });
    expect(readIntent('{"intent":"hack"}')).toBeNull();
    expect(readIntent('not json')).toBeNull();
  });

  it('reports blocked on 429 and error on failures, without a key does nothing', async () => {
    delete process.env.GEMINI_API_KEY;
    expect(geminiFromEnv()).toBeNull();
    process.env.GEMINI_API_KEY = 'k';
    const answer = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const ctx = { today: '2026-12-23', members: ['민지'] };
    expect(await geminiFromEnv(answer(429))!('검수', ctx)).toEqual({ ok: false, reason: 'blocked' });
    expect(await geminiFromEnv(answer(500))!('검수', ctx)).toEqual({ ok: false, reason: 'error' });
    const ok = answer(200, { candidates: [{ content: { parts: [{ text: '{"intent":"mine"}' }] } }] });
    expect(await geminiFromEnv(ok)!('나 뭐 남았지', ctx)).toMatchObject({ ok: true, value: { intent: 'mine' } });
    delete process.env.GEMINI_API_KEY;
  });
});
