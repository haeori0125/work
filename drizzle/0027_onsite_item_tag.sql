ALTER TABLE "onsite_items" ADD COLUMN "tag" text;--> statement-breakpoint
-- 사진에서 옮긴 일정: 과제·단어는 배포, 시험은 단어 시험
UPDATE "onsite_items" SET "tag" = CASE WHEN "kind" = 'test' THEN '단어 시험' WHEN "text" = '졸업 모의고사' THEN '기타' ELSE '배포' END;
