CREATE TABLE "channel_message_days" (
	"guild_id" text NOT NULL,
	"guild_game_id" bigint NOT NULL,
	"day" date NOT NULL,
	"writers" smallint NOT NULL,
	CONSTRAINT "channel_message_days_guild_game_id_day_pk" PRIMARY KEY("guild_game_id","day")
);
--> statement-breakpoint
CREATE TABLE "channel_orders" (
	"guild_id" text NOT NULL,
	"category_id" text NOT NULL,
	"known" jsonb NOT NULL,
	"sorted" boolean DEFAULT true NOT NULL,
	"pending" jsonb,
	"pins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"arrivals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_pinned_at" timestamp with time zone,
	"refusals" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "channel_orders_guild_id_category_id_pk" PRIMARY KEY("guild_id","category_id")
);
--> statement-breakpoint
ALTER TABLE "guild_game_matches" ADD COLUMN "open_channel_id" text;--> statement-breakpoint
ALTER TABLE "guild_games" ADD COLUMN "sort_score" double precision;--> statement-breakpoint
ALTER TABLE "channel_message_days" ADD CONSTRAINT "channel_message_days_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_message_days" ADD CONSTRAINT "channel_message_days_guild_game_id_guild_games_id_fk" FOREIGN KEY ("guild_game_id") REFERENCES "public"."guild_games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_orders" ADD CONSTRAINT "channel_orders_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_message_days_guild_idx" ON "channel_message_days" USING btree ("guild_id");