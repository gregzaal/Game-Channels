CREATE TABLE "alerts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "alerts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"fleet" text DEFAULT 'prod' NOT NULL,
	"key" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"audience" text DEFAULT 'hosted' NOT NULL,
	"severity" text DEFAULT 'warn' NOT NULL,
	"message" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"resolved_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"claimed_until" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_reminded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "catalogue_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"seed_version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalogue_state_one_row" CHECK ("catalogue_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "game_app_ids" (
	"application_id" text PRIMARY KEY NOT NULL,
	"game_id" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "game_names" (
	"norm_name" text PRIMARY KEY NOT NULL,
	"game_id" bigint NOT NULL,
	"display_name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "games" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "games_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"kind" text DEFAULT 'unknown' NOT NULL,
	"common_rank" integer,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "guild_fleet_presence" (
	"guild_id" text NOT NULL,
	"fleet" text DEFAULT 'prod' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guild_fleet_presence_guild_id_fleet_pk" PRIMARY KEY("guild_id","fleet")
);
--> statement-breakpoint
CREATE TABLE "guild_game_matches" (
	"guild_id" text NOT NULL,
	"game_id" bigint NOT NULL,
	"guild_game_id" bigint,
	"disposition" text NOT NULL,
	CONSTRAINT "guild_game_matches_guild_id_game_id_pk" PRIMARY KEY("guild_id","game_id"),
	CONSTRAINT "guild_game_matches_target" CHECK (("guild_game_matches"."disposition" = 'match') = ("guild_game_matches"."guild_game_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "guild_games" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "guild_games_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"guild_id" text NOT NULL,
	"name" text NOT NULL,
	"sort_key" text NOT NULL,
	"state" text DEFAULT 'creating' NOT NULL,
	"access_mode" text DEFAULT 'direct' NOT NULL,
	"channel_id" text,
	"role_id" text,
	"thread_id" text,
	"placed_by" text DEFAULT 'bot' NOT NULL,
	"source" text NOT NULL,
	"last_played_on" date,
	"last_message_at" timestamp with time zone,
	"quiet_snoozed_until" timestamp with time zone,
	"pre_archive" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "guild_resources" (
	"guild_id" text NOT NULL,
	"kind" text NOT NULL,
	"ordinal" integer DEFAULT 0 NOT NULL,
	"discord_id" text NOT NULL,
	"range_start" text,
	"managed" boolean DEFAULT true NOT NULL,
	"content_hash" text,
	CONSTRAINT "guild_resources_guild_id_kind_ordinal_pk" PRIMARY KEY("guild_id","kind","ordinal")
);
--> statement-breakpoint
CREATE TABLE "guilds" (
	"guild_id" text PRIMARY KEY NOT NULL,
	"auth_status" text DEFAULT 'trial' NOT NULL,
	"auth_expires_at" timestamp with time zone,
	"grace_until" timestamp with time zone,
	"bot_removed_at" timestamp with time zone,
	"name" text,
	"icon_hash" text,
	"owner_id" text,
	"preferred_locale" text,
	"first_command_locale" text,
	"member_count" integer,
	"member_count_updated_at" timestamp with time zone,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identify_buckets" (
	"fleet" text DEFAULT 'prod' NOT NULL,
	"bucket" integer NOT NULL,
	"last_identify_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identify_buckets_fleet_bucket_pk" PRIMARY KEY("fleet","bucket")
);
--> statement-breakpoint
CREATE TABLE "job_runs" (
	"job" text PRIMARY KEY NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_run_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member_prefs" (
	"guild_id" text NOT NULL,
	"user_id" text NOT NULL,
	"auto_add" boolean DEFAULT true NOT NULL,
	CONSTRAINT "member_prefs_guild_id_user_id_pk" PRIMARY KEY("guild_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"guild_id" text NOT NULL,
	"user_id" text NOT NULL,
	"guild_game_id" bigint NOT NULL,
	"state" text NOT NULL,
	"source" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_guild_id_user_id_guild_game_id_pk" PRIMARY KEY("guild_id","user_id","guild_game_id")
);
--> statement-breakpoint
CREATE TABLE "metrics_daily" (
	"bucket" timestamp with time zone NOT NULL,
	"metric" text NOT NULL,
	"fleet" text DEFAULT 'prod' NOT NULL,
	"instance" text DEFAULT '' NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"value" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metrics_daily_bucket_metric_fleet_instance_key_pk" PRIMARY KEY("bucket","metric","fleet","instance","key")
);
--> statement-breakpoint
CREATE TABLE "metrics_hourly" (
	"bucket" timestamp with time zone NOT NULL,
	"metric" text NOT NULL,
	"fleet" text DEFAULT 'prod' NOT NULL,
	"instance" text DEFAULT '' NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"value" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metrics_hourly_bucket_metric_fleet_instance_key_pk" PRIMARY KEY("bucket","metric","fleet","instance","key")
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"kind" text NOT NULL,
	"guild_game_id" bigint,
	"step" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ops_audit" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ops_audit_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target" text,
	"fleet" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "play_activity" (
	"guild_id" text NOT NULL,
	"game_id" bigint NOT NULL,
	"user_id" text NOT NULL,
	"last_seen_on" date NOT NULL,
	CONSTRAINT "play_activity_guild_id_game_id_user_id_pk" PRIMARY KEY("guild_id","game_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "runtime_flags" (
	"fleet" text DEFAULT 'prod' NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"description" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_flags_fleet_key_pk" PRIMARY KEY("fleet","key")
);
--> statement-breakpoint
CREATE TABLE "shard_leases" (
	"fleet" text DEFAULT 'prod' NOT NULL,
	"shard_id" integer NOT NULL,
	"total_shards" integer NOT NULL,
	"instance_id" text,
	"heartbeat_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shard_leases_fleet_shard_id_pk" PRIMARY KEY("fleet","shard_id")
);
--> statement-breakpoint
CREATE TABLE "updates" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "updates_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"guild_id" text NOT NULL,
	"game_id" bigint,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"channel_id" text,
	"message_id" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"snooze_until" timestamp with time zone,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "game_app_ids" ADD CONSTRAINT "game_app_ids_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_names" ADD CONSTRAINT "game_names_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_game_matches" ADD CONSTRAINT "guild_game_matches_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_game_matches" ADD CONSTRAINT "guild_game_matches_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_game_matches" ADD CONSTRAINT "guild_game_matches_guild_game_id_guild_games_id_fk" FOREIGN KEY ("guild_game_id") REFERENCES "public"."guild_games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_games" ADD CONSTRAINT "guild_games_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_resources" ADD CONSTRAINT "guild_resources_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_prefs" ADD CONSTRAINT "member_prefs_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_guild_game_id_guild_games_id_fk" FOREIGN KEY ("guild_game_id") REFERENCES "public"."guild_games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_guild_game_id_guild_games_id_fk" FOREIGN KEY ("guild_game_id") REFERENCES "public"."guild_games"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "updates" ADD CONSTRAINT "updates_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "updates" ADD CONSTRAINT "updates_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_open_key" ON "alerts" USING btree ("fleet","key","target") WHERE resolved_at IS NULL;--> statement-breakpoint
CREATE INDEX "alerts_undelivered_idx" ON "alerts" USING btree ("opened_at") WHERE delivered_at IS NULL;--> statement-breakpoint
CREATE INDEX "alerts_claimable_idx" ON "alerts" USING btree ("fleet","opened_at") WHERE delivered_at IS NULL AND resolved_at IS NULL;--> statement-breakpoint
CREATE INDEX "alerts_recent_idx" ON "alerts" USING btree ("opened_at");--> statement-breakpoint
CREATE INDEX "game_app_ids_game_idx" ON "game_app_ids" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "game_names_game_idx" ON "game_names" USING btree ("game_id");--> statement-breakpoint
CREATE UNIQUE INDEX "games_common_rank_key" ON "games" USING btree ("common_rank");--> statement-breakpoint
CREATE INDEX "guild_fleet_presence_fleet_idx" ON "guild_fleet_presence" USING btree ("fleet","removed_at");--> statement-breakpoint
CREATE INDEX "guild_game_matches_game_idx" ON "guild_game_matches" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "guild_game_matches_guild_game_idx" ON "guild_game_matches" USING btree ("guild_game_id");--> statement-breakpoint
CREATE INDEX "guild_games_guild_state_idx" ON "guild_games" USING btree ("guild_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "guild_games_channel_key" ON "guild_games" USING btree ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guild_games_role_key" ON "guild_games" USING btree ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guild_games_thread_key" ON "guild_games" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "memberships_game_state_idx" ON "memberships" USING btree ("guild_game_id","state");--> statement-breakpoint
CREATE INDEX "metrics_daily_metric_idx" ON "metrics_daily" USING btree ("metric","bucket");--> statement-breakpoint
CREATE INDEX "metrics_hourly_metric_idx" ON "metrics_hourly" USING btree ("metric","bucket");--> statement-breakpoint
CREATE UNIQUE INDEX "operations_idempotency_key" ON "operations" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "operations_running_idx" ON "operations" USING btree ("guild_id") WHERE state = 'running';--> statement-breakpoint
CREATE INDEX "operations_guild_game_idx" ON "operations" USING btree ("guild_game_id");--> statement-breakpoint
CREATE INDEX "ops_audit_created_idx" ON "ops_audit" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "play_activity_guild_user_idx" ON "play_activity" USING btree ("guild_id","user_id");--> statement-breakpoint
CREATE INDEX "shard_leases_instance_idx" ON "shard_leases" USING btree ("instance_id");--> statement-breakpoint
CREATE UNIQUE INDEX "updates_open_key" ON "updates" USING btree ("guild_id","kind","subject") WHERE state = 'open';--> statement-breakpoint
CREATE INDEX "updates_guild_idx" ON "updates" USING btree ("guild_id","created_at");--> statement-breakpoint
CREATE INDEX "updates_game_idx" ON "updates" USING btree ("game_id");