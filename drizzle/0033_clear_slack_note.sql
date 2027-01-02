-- 슬랙에서 바꾼 출근 변동에 사유로 붙던 'Slack' 표시를 지운다(사유 칸이 비어 있게)
UPDATE "onsite_lecture_changes" SET "note" = NULL WHERE lower(trim("note")) = 'slack';
