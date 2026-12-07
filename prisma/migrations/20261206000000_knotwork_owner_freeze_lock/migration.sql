-- Knotwork D-275 (Shane, chat 2026-12-06): the owner-freeze lock found by the second pre-merge review of #18
-- (numbered D-265 on PR #22's branch; that number is not on main, and #26 uses it too) as a NEW migration.
-- Migration 20261203000000_knotwork_owner_freeze is applied (merged with #18, aebb406) and is not edited; its function
-- knotwork_owner_freeze() is not replaced (D-196: no CREATE OR REPLACE of an old function).
--
-- THE HOLE. knotwork_owner_freeze()'s INSERT branch said "this person is already an owner here, so nobody
-- arrives" from a plain EXISTS read and returned before the "Org" write and rules 1 and 2. A plain read also sees a row
-- that another transaction is deleting, or deleted after this one's snapshot: a removed partner came back through a
-- REPEATABLE READ snapshot older than the removal, or by racing the uncommitted delete at READ COMMITTED; and a third
-- owner rode in on a row deleted in the same transaction that created the wedding.
--
-- THE FIX. A new function, knotwork_owner_freeze_locked(), the same as knotwork_owner_freeze() line for line except
-- that one read: PERFORM ... FOR UPDATE; IF FOUND (a structure test in tests/knotwork/owner-freeze.test.ts holds the
-- two bodies equal apart from it). A new trigger, "Membership_owner_freeze_locked", fires it, and the old trigger
-- "Membership_owner_freeze" is dropped here, so exactly one owner-freeze trigger is on "Membership".
--
-- Order: the new trigger is created BEFORE the old one is dropped, so the table is never without one. DROP TRIGGER
-- has no IF EXISTS: a database that does not have the old trigger is not the one this was written for, and it stops.
--
-- The table lock comes FIRST (D-286, from the review of #27). Without it, CREATE TRIGGER takes SHARE ROW EXCLUSIVE and
-- DROP TRIGGER then upgrades to ACCESS EXCLUSIVE; beside an app session that has read "Membership" and then writes
-- it, that deadlocks, and the app's write is the one aborted (40P01; reproduced). Taken up front, the migration
-- waits for the app's transaction to finish, then runs. The cost is that writes to "Membership" wait for the
-- migration's few statements.
--
-- One transaction or nothing (D-287). LOCK TABLE is refused outside a transaction block. Prisma sends the file as one
-- multi-statement query, which Postgres runs as one implicit transaction, so the whole file applies or none of it
-- does. Run statement by statement (psql -v ON_ERROR_STOP=1 -f, without -1), it stops at this first line, before
-- anything is created, so a re-run starts clean. Plain psql -f without ON_ERROR_STOP would go on past the error and
-- apply the rest outside a transaction: do not apply it that way. By hand: psql -1 -v ON_ERROR_STOP=1 -f.
-- "Membership" has no other BEFORE trigger (Membership_pairing_latch is AFTER), so the new name changes no firing order.
-- The old function stays, unattached. Consequence: inserting an owner row needs UPDATE on "Membership" as
-- well as INSERT (FOR UPDATE); the app's logins hold both.
-- Pinned search_path (D-209). Nothing here is in the Prisma schema. Hand-written (D-04).
-- To undo: a new migration that creates "Membership_owner_freeze" on knotwork_owner_freeze() again and drops
-- "Membership_owner_freeze_locked".

LOCK TABLE "Membership" IN ACCESS EXCLUSIVE MODE;

CREATE FUNCTION knotwork_owner_freeze_locked() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  moved boolean := false;
  arrives boolean;
  has_wedding boolean;
  paired boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Rule 5: no lookup, so no row-level security setting can hide anything from it.
    IF NEW."orgId" <> OLD."orgId" AND (OLD."role" = 'owner' OR NEW."role" = 'owner') THEN
      RAISE EXCEPTION 'knotwork owner set: a partner''s membership cannot be moved to another person or workspace' USING ERRCODE = 'check_violation';
    END IF;
    moved := NEW."userId" <> OLD."userId";
    -- Rule 3: a paired workspace's owner row is never re-pointed at another person, whatever role it ends with.
    IF moved AND OLD."role" = 'owner' THEN
      UPDATE "Org" SET "updatedAt" = "updatedAt" WHERE "id" = OLD."orgId";
      IF EXISTS (SELECT 1 FROM "Wedding" w WHERE w."orgId" = OLD."orgId" AND w."pairedAt" IS NOT NULL) THEN
        RAISE EXCEPTION 'knotwork owner set: a partner''s membership cannot be moved to another person or workspace' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    arrives := NEW."role" = 'owner' AND (OLD."role" <> 'owner' OR moved);
  ELSE
    arrives := NEW."role" = 'owner';
    -- An insert of a row that is already there as an owner (an upsert) is nobody arriving: the insert itself will
    -- conflict, and its DO UPDATE, if any, is judged as an update. The row is LOCKED, not just read (D-275): a plain
    -- read also sees a row that another transaction is deleting, or deleted after this one's snapshot, and the insert
    -- then went through unjudged (a removed partner came back; a third owner rode in beside a wedding being created).
    -- FOR UPDATE waits for the other transaction and then looks again; from a stale REPEATABLE READ or SERIALIZABLE
    -- snapshot it is a serialization failure. If the row is gone, the person is arriving and is judged below.
    IF arrives THEN
      PERFORM 1 FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."userId" = NEW."userId" AND m."role" = 'owner' FOR UPDATE;
      IF FOUND THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  IF NOT arrives THEN
    RETURN NEW;
  END IF;

  UPDATE "Org" SET "updatedAt" = "updatedAt" WHERE "id" = NEW."orgId";
  SELECT count(*) > 0, coalesce(bool_or(w."pairedAt" IS NOT NULL), false) INTO has_wedding, paired FROM "Wedding" w WHERE w."orgId" = NEW."orgId";
  IF paired THEN
    RAISE EXCEPTION 'knotwork owner set: this wedding already has its two partners; nobody else can become one' USING ERRCODE = 'check_violation';
  END IF;
  -- Rule 1. The row being written is not counted: on INSERT it is not there yet, and on UPDATE the old row is left
  -- out by its key ("Membership" is keyed by workspace and person).
  IF has_wedding AND (SELECT count(*) FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."role" = 'owner'
                        AND (TG_OP = 'INSERT' OR NOT (m."orgId" = OLD."orgId" AND m."userId" = OLD."userId"))) >= 2 THEN
    RAISE EXCEPTION 'knotwork owner set: a wedding has at most two partners' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Membership_owner_freeze_locked" BEFORE INSERT OR UPDATE ON "Membership" FOR EACH ROW EXECUTE FUNCTION knotwork_owner_freeze_locked();
DROP TRIGGER "Membership_owner_freeze" ON "Membership";
