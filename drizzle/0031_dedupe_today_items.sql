-- 12/31 현장 할 일 중복 정리: 같은 날·시간대에 띄어쓰기와 끝의 '문자'를 빼고 같은 내용이면 하나만 남긴다(체크된 것 > 먼저 만든 것)
DELETE FROM "onsite_items" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "date", "slot", regexp_replace(replace("text", ' ', ''), '문자$', '')
      ORDER BY ("done_at" IS NULL), "id"
    ) AS n
    FROM "onsite_items" WHERE "date" = '2026-12-31'
  ) d WHERE d.n > 1
);
