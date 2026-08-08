CREATE TABLE "mastra_memory_cleanup_tasks" (
	"chat_id" uuid PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "mastra_memory_cleanup_attempts_idx" ON "mastra_memory_cleanup_tasks" USING btree ("attempts");