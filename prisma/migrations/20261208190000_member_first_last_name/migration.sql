-- Profile: first and last name. `name` stays the full name shown everywhere.
ALTER TABLE "members" ADD COLUMN "firstName" TEXT NOT NULL DEFAULT '';
ALTER TABLE "members" ADD COLUMN "lastName" TEXT NOT NULL DEFAULT '';

-- Existing members: the first word is the first name, the rest the last name.
UPDATE "members" SET
  "firstName" = split_part(btrim("name"), ' ', 1),
  "lastName"  = btrim(substr(btrim("name"), length(split_part(btrim("name"), ' ', 1)) + 1));
