-- Knotwork D-220 (owner decision Q6 of the per-person-roles plan, PR #10; the plan's proposed "D-207"): the owner set
-- is frozen at two once paired. Plan section 3, "The owner set"; section 7, step 3.
--
-- THE HOLE. Two keys mean two people. But one partner could make a third owner (the template lets an owner promote a
-- member, src/core/authz/permissions.ts mayAssign; raw SQL can insert a "User" and a "Membership") and approve their
-- own request as it. The pairing latch (D-56) fires only on an insert or a change of "role", and only to set
-- "pairedAt"; nothing refused a new owner.
--
-- THE RULES, all on writes from now on (no existing row is re-checked):
--   1. A workspace that has a wedding never has more than two owners.
--   2. Once its wedding is paired, nobody ARRIVES as an owner: no membership is inserted as owner, none is changed to
--      owner, and no owner row is re-pointed at it (an UPDATE of "userId" or "orgId" keeps the role, so today's latch
--      never saw it).
--   3. Once paired, an owner row's "userId" and "orgId" never change.
--   4. A wedding cannot be created in a workspace that already has more than two owners.
-- Removing or demoting a partner is still allowed (a pending request then has nobody to approve it). Replacing a
-- partner is an operator act: only the table's owner role can switch these triggers off.
--
--   5. An owner row's "orgId" never changes at all, wedding or not (found by this change's review): a row moved
--      between workspaces writes two of them, and under row-level security the function can be shown only one. It
--      needs no lookup, so nothing can blind it. (An earlier version of this comment called a moved row "the one way
--      a second owner could arrive without the latch". It is not the only one: Membership_pairing_latch itself, an
--      older trigger this migration does not touch, can be blinded under row-level security. Recorded as open, D-267.)
--
-- Both functions WRITE the "Org" row (set "updatedAt" to itself), not only lock it as Membership_pairing_latch does:
-- two arrivals at once, or an arrival while the wedding is being created, are judged one after the other at READ
-- COMMITTED, and a REPEATABLE READ or SERIALIZABLE transaction whose snapshot is older than the other's commit gets
-- a serialization failure instead of judging by a workspace that no longer looks like that (the review's finding: a
-- row lock alone lets a stale snapshot through).
-- New triggers only; no old function is replaced or dropped (D-196). Each function is created with the pinned
-- search_path (D-209). Nothing here is in the Prisma schema. Hand-written (D-04).
-- To undo: a new migration that removes the two triggers "Membership_owner_freeze" and "Wedding_owner_freeze".

CREATE FUNCTION knotwork_owner_freeze() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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
    -- conflict, and its DO UPDATE, if any, is judged as an update. The row is LOCKED, not just read (the second
    -- review's finding, D-265): a plain read also sees a row that another transaction is deleting, or deleted after
    -- this one's snapshot, and the insert then went through unjudged (a removed partner came back; a third owner rode
    -- in beside a wedding being created). FOR UPDATE waits for the other transaction and then looks again; from a
    -- stale REPEATABLE READ or SERIALIZABLE snapshot it is a serialization failure. If the row is gone, the person is
    -- arriving and is judged below like anyone else.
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
CREATE TRIGGER "Membership_owner_freeze" BEFORE INSERT OR UPDATE ON "Membership" FOR EACH ROW EXECUTE FUNCTION knotwork_owner_freeze();

-- Rule 4. Named to fire after Wedding_born_paired (BEFORE INSERT triggers fire in name order).
CREATE FUNCTION knotwork_wedding_owner_freeze() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE "Org" SET "updatedAt" = "updatedAt" WHERE "id" = NEW."orgId";
  IF (SELECT count(*) FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."role" = 'owner') > 2 THEN
    RAISE EXCEPTION 'knotwork owner set: a wedding has at most two partners; this workspace has more than two owners' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Wedding_owner_freeze" BEFORE INSERT ON "Wedding" FOR EACH ROW EXECUTE FUNCTION knotwork_wedding_owner_freeze();
