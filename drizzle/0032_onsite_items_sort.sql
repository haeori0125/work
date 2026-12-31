-- 이미 들어간 할 일도 종류별 자리(배포 → 시험 → 출결 → 문자 → 기타)로 한 번 맞춘다. 이후엔 자유롭게 옮길 수 있다
UPDATE "onsite_items" SET "sort" = (CASE COALESCE("tag", CASE WHEN "kind" = 'test' THEN '단어 시험' ELSE '배포' END)
  WHEN '배포' THEN 0 WHEN '단어 시험' THEN 1 WHEN '모의고사' THEN 2 WHEN '검사' THEN 3 WHEN '출결' THEN 4 WHEN '문자' THEN 5 WHEN '기타' THEN 90 ELSE 50 END) * 100 + ("sort" % 100);
