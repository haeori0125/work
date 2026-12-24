import { describe, expect, it } from 'vitest';
import { parseCommand } from '@/lib/slack';

describe('parseCommand: 다양한 말투', () => {
  const cases: [string, string][] = [
    ['오늘 할 거', 'team'],
    ['오늘 누가 뭐 해', 'team'],
    ['나 뭐 해야 돼', 'mine'],
    ['내가 할 거 뭐야', 'mine'],
    ['내 거', 'mine'],
    ['할 일 목록', 'mine'],
    ['다음주 뭐해', 'week'],
    ['이번주 나 뭐해', 'week'],
    ['금욜 할 일', 'day'],
    ['26일 할 일', 'day'],
    ['12/26 일정', 'day'],
    ['민지꺼', 'person'],
    ['민지 오늘 뭐 해', 'day'],
    ['민지 내일 할 일', 'day'],
    ['안 끝난 거', 'mine'],
    ['미완료 업무', 'mine'],
    ['민지 안 끝난 거', 'person'],
    ['마감 언제야', 'deadline'],
    ['마감 다가오는 거', 'deadline'],
    ['검수 끝', 'done'],
    ['검수 했어', 'done'],
    ['검수 다 함', 'done'],
    ['검수 완료 처리해줘', 'done'],
    ['검수 체크', 'done'],
    ['검수 다시 해야 돼', 'undo'],
    ['이번주 출근 누구야', 'lecture'],
    ['오늘 누가 나와', 'lecture'],
    ['다음주 강남 누구 나와', 'lecture'],
    ['검수 없애줘', 'delete'],
    ['검수 고쳐줘', 'edit'],
    ['검수 바꿔줘', 'edit'],
    ['도와줘', 'help'],
    ['어떻게 써', 'help'],
    ['금요일 회의 자료 만들기', 'create'],
    ['이번주 회의록 정리', 'create'],
    ['모의고사 검수', 'create'],
    ['민지한테 금요일까지 검수 맡겨줘', 'create'],
  ];
  it.each(cases)('%s → %s', (text, kind) => { expect(parseCommand(text).kind).toBe(kind); });
  it('keeps the original wording as the task title', () => {
    expect(parseCommand('이번주 회의록 정리')).toEqual({ kind: 'create', title: '이번주 회의록 정리' });
  });
});
