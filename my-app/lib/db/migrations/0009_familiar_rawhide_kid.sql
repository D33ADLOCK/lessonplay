CREATE TABLE "storage_cleanup_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" uuid,
	"object_key" text NOT NULL,
	"object_class" varchar(32) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "storage_cleanup_tasks_object_key_uq" ON "storage_cleanup_tasks" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "storage_cleanup_tasks_chat_id_idx" ON "storage_cleanup_tasks" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "storage_cleanup_tasks_attempts_idx" ON "storage_cleanup_tasks" USING btree ("attempts");