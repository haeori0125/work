ALTER TABLE "onsite_defaults_done" ADD COLUMN "set" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "onsite_defaults_done" DROP CONSTRAINT "onsite_defaults_done_lecture_id_date_pk";--> statement-breakpoint
ALTER TABLE "onsite_defaults_done" ADD CONSTRAINT "onsite_defaults_done_lecture_id_date_set_pk" PRIMARY KEY("lecture_id","date","set");
