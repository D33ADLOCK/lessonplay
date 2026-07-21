CREATE TABLE "draft_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" uuid NOT NULL,
	"previous_revision_id" uuid,
	"project_kind" varchar(32) NOT NULL,
	"manifest" jsonb NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"files" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "draft_revisions" ADD CONSTRAINT "draft_revisions_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "draft_revisions_chat_id_idx" ON "draft_revisions" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "draft_revisions_created_at_idx" ON "draft_revisions" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "draft_revisions_chat_previous_uq" ON "draft_revisions" USING btree ("chat_id","previous_revision_id") WHERE "draft_revisions"."previous_revision_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "draft_revisions_chat_root_uq" ON "draft_revisions" USING btree ("chat_id") WHERE "draft_revisions"."previous_revision_id" is null;