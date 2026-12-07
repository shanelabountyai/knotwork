-- Knotwork D-289 (Shane, in session 2026-12-07): closes D-267, the pairing latch blinded under row-level security.
-- Migration 20261124000004_knotwork_pairing_latch is applied and is not edited; knotwork_pairing_latch() is not
-- replaced (D-196: no CREATE OR REPLACE of an old function).
--
-- THE HOLE. "Membership_pairing_latch" is an AFTER trigger, so it runs after the statement's RETURNING list. An owner
-- INSERT ... RETURNING set_config('app.org_id', <another workspace or ''>, true) changes the setting the row-level
-- policies read before the latch counts owners. Under FORCE ROW LEVEL SECURITY it then sees no owners and no wedding:
-- two partners, "pairedAt" NULL, so removing one is allowed (the freeze reads "pairedAt") and solo approval comes back.
--
-- THE FIX. A new function, knotwork_pairing_latch_pinned(): the old body, run with app.org_id set to the new row's own
-- workspace and put back to what the caller had afterwards. SECURITY DEFINER alone (the option as asked) would not do
-- it: these tables FORCE row-level security, which binds the owner too, and only a superuser or BYPASSRLS login
-- would see past it. "Wedding_born_paired" is a BEFORE trigger and runs before RETURNING, so it is left as it is.
--
-- The trigger keeps its name, so the firing order and every test that switches it off are unchanged: the old one is
-- dropped and the new one created in the same transaction, after the table lock (D-286, D-287: the lock first; one
-- transaction or nothing; by hand: psql -1 -v ON_ERROR_STOP=1 -f). DROP TRIGGER is this migration's one exception to
-- D-196, as D-285 was. The old function stays, unattached. Pinned search_path (D-209). Hand-written (D-04).
-- To undo: a new migration that recreates "Membership_pairing_latch" on knotwork_pairing_latch().

LOCK TABLE "Membership" IN ACCESS EXCLUSIVE MODE;

CREATE FUNCTION knotwork_pairing_latch_pinned() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  w RECORD;
  caller_org text := current_setting('app.org_id', true);
BEGIN
  IF NEW."role" <> 'owner' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.org_id', NEW."orgId"::text, true);
  PERFORM 1 FROM "Org" o WHERE o."id" = NEW."orgId" FOR UPDATE;
  IF (SELECT count(*) FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."role" = 'owner') >= 2 THEN
    FOR w IN UPDATE "Wedding" SET "pairedAt" = CURRENT_TIMESTAMP WHERE "orgId" = NEW."orgId" AND "pairedAt" IS NULL RETURNING "id", "title" LOOP
      INSERT INTO "AuditEvent" ("orgId", "actorUserId", "action", "targetType", "targetId", "data")
      VALUES (NEW."orgId", NULL, 'knotwork.wedding.paired', 'wedding', w."id"::text,
              jsonb_build_object('label', w."title", 'before', jsonb_build_object('paired', false), 'after', jsonb_build_object('paired', true)));
    END LOOP;
  END IF;
  PERFORM set_config('app.org_id', coalesce(caller_org, ''), true);
  RETURN NULL;
END;
$$;

DROP TRIGGER "Membership_pairing_latch" ON "Membership";
CREATE TRIGGER "Membership_pairing_latch" AFTER INSERT OR UPDATE OF "role" ON "Membership" FOR EACH ROW EXECUTE FUNCTION knotwork_pairing_latch_pinned();
