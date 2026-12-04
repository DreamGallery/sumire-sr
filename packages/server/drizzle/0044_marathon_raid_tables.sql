CREATE TABLE "marathon_raid_participants" (
	"id" text PRIMARY KEY NOT NULL,
	"raid_id" text NOT NULL,
	"player_id" text NOT NULL,
	"score" bigint DEFAULT 0 NOT NULL,
	"hit_count" integer DEFAULT 0 NOT NULL,
	"card_infos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reward_claimed" boolean DEFAULT false NOT NULL,
	"claimed_at" timestamp with time zone,
	"clear_rewards" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"mvp_rewards" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "marathon_raids" (
	"id" text PRIMARY KEY NOT NULL,
	"marathon_id" text NOT NULL,
	"raid_quest_id" text NOT NULL,
	"difficulty_number" integer NOT NULL,
	"difficulty_level" integer NOT NULL,
	"live_skip_type" integer DEFAULT 2 NOT NULL,
	"host_player_id" text NOT NULL,
	"clear_score" bigint NOT NULL,
	"total_score" bigint DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"cleared" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "marathon_raid_participants" ADD CONSTRAINT "marathon_raid_participants_raid_id_marathon_raids_id_fk" FOREIGN KEY ("raid_id") REFERENCES "public"."marathon_raids"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marathon_raid_participants" ADD CONSTRAINT "marathon_raid_participants_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marathon_raids" ADD CONSTRAINT "marathon_raids_host_player_id_players_id_fk" FOREIGN KEY ("host_player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "marathon_raid_participants_raid_player_idx" ON "marathon_raid_participants" USING btree ("raid_id","player_id");--> statement-breakpoint
CREATE INDEX "marathon_raid_participants_player_idx" ON "marathon_raid_participants" USING btree ("player_id");--> statement-breakpoint
CREATE INDEX "marathon_raids_marathon_idx" ON "marathon_raids" USING btree ("marathon_id","started_at");--> statement-breakpoint
CREATE INDEX "marathon_raids_host_idx" ON "marathon_raids" USING btree ("host_player_id","marathon_id");