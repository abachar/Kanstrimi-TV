-- A variant is shown to a profile or hidden from it by hand, profile by profile, above its filter: the
-- switch that hid a variant for everyone goes, what it hid becomes « hidden » for every profile.
CREATE TABLE "app_profile_stream_overrides" (
	"xtream_id" integer NOT NULL,
	"profile_id" integer NOT NULL,
	"visible" boolean NOT NULL,
	CONSTRAINT "app_profile_stream_overrides_xtream_id_profile_id_pk" PRIMARY KEY("xtream_id","profile_id")
);
--> statement-breakpoint
ALTER TABLE "app_profile_stream_overrides" ADD CONSTRAINT "app_profile_stream_overrides_xtream_id_xtream_streams_id_fk" FOREIGN KEY ("xtream_id") REFERENCES "public"."xtream_streams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_profile_stream_overrides" ADD CONSTRAINT "app_profile_stream_overrides_profile_id_app_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."app_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "app_profile_stream_overrides" ("xtream_id", "profile_id", "visible")
SELECT s."xtream_id", p."id", false FROM "catalog_streams" s CROSS JOIN "app_profiles" p WHERE s."hidden";--> statement-breakpoint
DELETE FROM "app_profile_streams" ps USING "catalog_streams" s WHERE ps."xtream_id" = s."xtream_id" AND s."hidden";--> statement-breakpoint
UPDATE "catalog_streams" SET "filtered" = true WHERE "hidden" AND "filtered" IS FALSE;--> statement-breakpoint
ALTER TABLE "catalog_streams" DROP COLUMN "hidden";
