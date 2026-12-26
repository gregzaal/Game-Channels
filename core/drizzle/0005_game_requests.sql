CREATE TABLE "game_request_waits" (
	"guild_id" text NOT NULL,
	"game_id" bigint NOT NULL,
	"user_id" text NOT NULL,
	"refusals" integer NOT NULL,
	"until" timestamp with time zone,
	"was_until" timestamp with time zone,
	CONSTRAINT "game_request_waits_guild_id_game_id_user_id_pk" PRIMARY KEY("guild_id","game_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "game_requests" (
	"update_id" bigint NOT NULL,
	"user_id" text NOT NULL,
	"guild_id" text NOT NULL,
	"game_id" bigint NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"opened" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_requests_update_id_user_id_pk" PRIMARY KEY("update_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "game_request_waits" ADD CONSTRAINT "game_request_waits_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_request_waits" ADD CONSTRAINT "game_request_waits_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_requests" ADD CONSTRAINT "game_requests_update_id_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."updates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_requests" ADD CONSTRAINT "game_requests_guild_id_guilds_guild_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("guild_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_requests" ADD CONSTRAINT "game_requests_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "game_request_waits_game_idx" ON "game_request_waits" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "game_requests_guild_user_idx" ON "game_requests" USING btree ("guild_id","user_id");--> statement-breakpoint
CREATE INDEX "game_requests_game_idx" ON "game_requests" USING btree ("game_id");