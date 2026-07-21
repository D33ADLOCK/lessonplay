ALTER TABLE "game_versions" ADD COLUMN "status" varchar(32) DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "game_versions" ADD COLUMN "idempotency_key" varchar(128);--> statement-breakpoint
ALTER TABLE "game_versions" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "game_versions" ADD COLUMN "abandoned_object_keys" jsonb;--> statement-breakpoint
ALTER TABLE "game_versions" ADD COLUMN "draft_revision_id" uuid;--> statement-breakpoint
CREATE INDEX "game_versions_chat_status_idx" ON "game_versions" USING btree ("chat_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "game_versions_chat_idempotency_key_uq" ON "game_versions" USING btree ("chat_id","idempotency_key") WHERE "game_versions"."idempotency_key" is not null;--> statement-breakpoint
-- Rows published before the state machine existed reached the end of the old
-- straight-line flow, so a version that already has a demo URL is exactly what
-- `ready` means. Without this backfill every historical game would stop being
-- playable, because all reads now filter on `status = 'ready'`.
UPDATE "game_versions" SET "status" = 'ready' WHERE "demo_url" IS NOT NULL;
