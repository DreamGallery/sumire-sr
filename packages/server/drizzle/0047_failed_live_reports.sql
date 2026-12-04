CREATE TABLE "failed_live_reports" (
	"player_id" text NOT NULL,
	"challenge" text NOT NULL,
	"formation" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"report" jsonb NOT NULL,
	CONSTRAINT "failed_live_reports_player_id_challenge_formation_pk" PRIMARY KEY("player_id","challenge","formation")
);
--> statement-breakpoint
ALTER TABLE "failed_live_reports" ADD CONSTRAINT "failed_live_reports_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "failed_live_reports_player_expiry_idx" ON "failed_live_reports" USING btree ("player_id","expires_at");