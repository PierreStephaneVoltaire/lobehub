ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "owner_type" text;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "owner_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "files_owner_type_owner_id_idx" ON "files" USING btree ("owner_type","owner_id");
