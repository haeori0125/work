CREATE TABLE "onsite_defaults_done" (
	"lecture_id" integer NOT NULL,
	"date" text NOT NULL,
	CONSTRAINT "onsite_defaults_done_lecture_id_date_pk" PRIMARY KEY("lecture_id","date")
);
--> statement-breakpoint
ALTER TABLE "onsite_items" ADD COLUMN "lecture_id" integer;--> statement-breakpoint
ALTER TABLE "onsite_defaults_done" ADD CONSTRAINT "onsite_defaults_done_lecture_id_onsite_lectures_id_fk" FOREIGN KEY ("lecture_id") REFERENCES "public"."onsite_lectures"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onsite_items" ADD CONSTRAINT "onsite_items_lecture_id_onsite_lectures_id_fk" FOREIGN KEY ("lecture_id") REFERENCES "public"."onsite_lectures"("id") ON DELETE cascade ON UPDATE no action;