ALTER TABLE "guild_games" ADD COLUMN "role_by" text DEFAULT 'bot' NOT NULL;--> statement-breakpoint
ALTER TABLE "guild_games" ADD COLUMN "keep_archive" boolean DEFAULT false NOT NULL;