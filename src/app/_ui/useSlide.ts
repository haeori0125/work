'use client';
import { useState } from 'react';

/**
 * 달·주를 넘길 때 쓰는 밀어 넣기 애니메이션 이름. k는 정렬되는 값(예: '2027-01', '2026-12-28').
 * 앞으로 가면 'slide-next', 뒤로 가면 'slide-prev'. 처음 그릴 때는 빈 문자열.
 */
export function useSlide(k: string): string {
  const [prev, setPrev] = useState(k);
  const [dir, setDir] = useState<'' | 'next' | 'prev'>('');
  if (prev !== k) {
    setPrev(k);
    setDir(k > prev ? 'next' : 'prev');
  }
  return dir ? ` slide-${dir}` : '';
}
