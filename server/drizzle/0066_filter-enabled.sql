-- A profile's filter is switched off without losing its query: the profile then sees everything of that kind.
ALTER TABLE "app_profile_filters" ADD COLUMN "enabled" boolean DEFAULT true NOT NULL;
