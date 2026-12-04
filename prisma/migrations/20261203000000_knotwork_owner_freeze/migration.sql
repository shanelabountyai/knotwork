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
-- Both functions take the same "Org" row lock as Membership_pairing_latch (20261124000004), so two arrivals at once,
-- or an arrival while the wedding is being created, are judged one after the other.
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
    moved := NEW."userId" <> OLD."userId" OR NEW."orgId" <> OLD."orgId";
    -- Rule 3: a paired workspace's owner row is never re-pointed, whatever role it ends with.
    IF moved AND OLD."role" = 'owner' THEN
      PERFORM 1 FROM "Org" o WHERE o."id" = OLD."orgId" FOR UPDATE;
      IF EXISTS (SELECT 1 FROM "Wedding" w WHERE w."orgId" = OLD."orgId" AND w."pairedAt" IS NOT NULL) THEN
        RAISE EXCEPTION 'knotwork owner set: a partner''s membership cannot be moved to another person or workspace' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    arrives := NEW."role" = 'owner' AND (OLD."role" <> 'owner' OR moved);
  ELSE
    arrives := NEW."role" = 'owner';
  END IF;
  IF NOT arrives THEN
    RETURN NEW;
  END IF;

  PERFORM 1 FROM "Org" o WHERE o."id" = NEW."orgId" FOR UPDATE;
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
  PERFORM 1 FROM "Org" o WHERE o."id" = NEW."orgId" FOR UPDATE;
  IF (SELECT count(*) FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."role" = 'owner') > 2 THEN
    RAISE EXCEPTION 'knotwork owner set: a wedding has at most two partners; this workspace has more than two owners' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Wedding_owner_freeze" BEFORE INSERT ON "Wedding" FOR EACH ROW EXECUTE FUNCTION knotwork_wedding_owner_freeze();
