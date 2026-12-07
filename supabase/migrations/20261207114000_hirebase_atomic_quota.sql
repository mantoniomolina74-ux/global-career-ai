
/*
 * GLOBAL CAREER AI V1.0
 * Hirebase Atomic Monthly Quota
 *
 * LOCAL REVIEW ONLY - NOT APPLIED TO SUPABASE
 *
 * Guarantees:
 * - Atomic monthly quota reservation.
 * - Unique UUID per reservation.
 * - No reservation ID reuse.
 * - Idempotent settlement.
 * - Protection against stale monthly settlements.
 * - Serialized quota operations.
 */

-- =========================================================
-- 1. MONTHLY QUOTA STATE
-- =========================================================

ALTER TABLE public.hirebase_sync_state
  ADD COLUMN IF NOT EXISTS quota_exhausted boolean NOT NULL DEFAULT false;


-- =========================================================
-- 2. INDIVIDUAL RESERVATION LEDGER
-- =========================================================

CREATE TABLE IF NOT EXISTS public.hirebase_quota_reservations (
  reservation_id uuid PRIMARY KEY,
  period_start date NOT NULL,
  reserved integer NOT NULL CHECK (reserved > 0),
  settled boolean NOT NULL DEFAULT false,
  actual integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,

  CONSTRAINT hirebase_quota_reservations_actual_check
    CHECK (
      actual IS NULL
      OR (actual >= 0 AND actual <= reserved)
    ),

  CONSTRAINT hirebase_quota_reservations_settlement_check
    CHECK (
      (settled = false AND actual IS NULL AND settled_at IS NULL)
      OR
      (settled = true AND actual IS NOT NULL AND settled_at IS NOT NULL)
    )
);

-- The ledger is accessed only through SECURITY DEFINER functions.
REVOKE ALL ON TABLE public.hirebase_quota_reservations
  FROM PUBLIC, anon, authenticated, service_role;


-- =========================================================
-- 3. REMOVE PREVIOUS FUNCTION SIGNATURES
-- =========================================================

DROP FUNCTION IF EXISTS
  public.reserve_hirebase_quota(date, integer, integer);

DROP FUNCTION IF EXISTS
  public.settle_hirebase_quota(date, integer, integer, integer);


-- =========================================================
-- 4. ATOMIC QUOTA RESERVATION
-- =========================================================

CREATE OR REPLACE FUNCTION public.reserve_hirebase_quota(
  p_reservation_id uuid,
  p_period_start date,
  p_requested integer,
  p_monthly_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_period_start date;
  v_consumed integer;
  v_exhausted boolean;
  v_reserved integer;
BEGIN
  IF p_reservation_id IS NULL
     OR p_period_start IS NULL
     OR p_requested IS NULL
     OR p_requested <= 0
     OR p_monthly_limit IS NULL
     OR p_monthly_limit <= 0 THEN
    RAISE EXCEPTION
      'Invalid Hirebase quota reservation parameters';
  END IF;

  INSERT INTO public.hirebase_sync_state (
    source,
    period_start,
    jobs_consumed
  )
  VALUES (
    'hirebase',
    p_period_start,
    0
  )
  ON CONFLICT (source) DO NOTHING;

  -- Serialize all quota operations through the state row.
  SELECT
    period_start,
    jobs_consumed,
    quota_exhausted
  INTO
    v_period_start,
    v_consumed,
    v_exhausted
  FROM public.hirebase_sync_state
  WHERE source = 'hirebase'
  FOR UPDATE;

  IF v_period_start > p_period_start THEN
    RAISE EXCEPTION 'Stale Hirebase quota period';
  END IF;

  -- Start a new monthly quota period.
  IF v_period_start < p_period_start THEN
    UPDATE public.hirebase_sync_state
    SET
      period_start = p_period_start,
      jobs_consumed = 0,
      quota_exhausted = false,
      updated_at = now()
    WHERE source = 'hirebase';

    v_consumed := 0;
    v_exhausted := false;
  END IF;

  -- A reservation UUID can never be reused.
  PERFORM 1
  FROM public.hirebase_quota_reservations
  WHERE reservation_id = p_reservation_id
  FOR UPDATE;

  IF FOUND THEN
    RAISE EXCEPTION
      'Hirebase quota reservation ID already exists';
  END IF;

  IF v_exhausted THEN
    RETURN 0;
  END IF;

  v_reserved := LEAST(
    p_requested,
    GREATEST(p_monthly_limit - v_consumed, 0)
  );

  IF v_reserved <= 0 THEN
    RETURN 0;
  END IF;

  -- Reserve quota atomically.
  UPDATE public.hirebase_sync_state
  SET
    jobs_consumed = v_consumed + v_reserved,
    updated_at = now()
  WHERE source = 'hirebase';

  INSERT INTO public.hirebase_quota_reservations (
    reservation_id,
    period_start,
    reserved
  )
  VALUES (
    p_reservation_id,
    p_period_start,
    v_reserved
  );

  RETURN v_reserved;
END;
$$;


-- =========================================================
-- 5. IDEMPOTENT QUOTA SETTLEMENT
-- =========================================================

CREATE OR REPLACE FUNCTION public.settle_hirebase_quota(
  p_reservation_id uuid,
  p_period_start date,
  p_reserved integer,
  p_actual integer,
  p_monthly_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_period_start date;
  v_consumed integer;
  v_exhausted boolean;
  v_new_consumed integer;
  v_reservation_period date;
  v_recorded_reserved integer;
  v_settled boolean;
  v_recorded_actual integer;
BEGIN
  IF p_reservation_id IS NULL
     OR p_period_start IS NULL
     OR p_reserved IS NULL
     OR p_reserved <= 0
     OR p_reserved > p_monthly_limit
     OR p_actual IS NULL
     OR p_actual < 0
     OR p_actual > p_reserved
     OR p_monthly_limit IS NULL
     OR p_monthly_limit <= 0 THEN
    RAISE EXCEPTION
      'Invalid Hirebase quota settlement parameters';
  END IF;

  -- Lock order: state first, reservation second.
  SELECT
    period_start,
    jobs_consumed,
    quota_exhausted
  INTO
    v_period_start,
    v_consumed,
    v_exhausted
  FROM public.hirebase_sync_state
  WHERE source = 'hirebase'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Hirebase quota state not found';
  END IF;

  SELECT
    period_start,
    reserved,
    settled,
    actual
  INTO
    v_reservation_period,
    v_recorded_reserved,
    v_settled,
    v_recorded_actual
  FROM public.hirebase_quota_reservations
  WHERE reservation_id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Hirebase quota reservation not found';
  END IF;

  IF v_reservation_period <> p_period_start
     OR v_recorded_reserved <> p_reserved THEN
    RAISE EXCEPTION
      'Hirebase quota reservation does not match settlement';
  END IF;

  -- Repeated settlement must not release quota twice.
  IF v_settled THEN
    IF v_recorded_actual <> p_actual THEN
      RAISE EXCEPTION
        'Hirebase quota reservation already settled differently';
    END IF;

    RETURN v_consumed;
  END IF;

  -- Never modify a newer monthly period.
  IF v_period_start > p_period_start THEN
    UPDATE public.hirebase_quota_reservations
    SET
      settled = true,
      actual = p_actual,
      settled_at = now()
    WHERE reservation_id = p_reservation_id;

    RETURN v_consumed;
  END IF;

  IF v_period_start < p_period_start THEN
    RAISE EXCEPTION 'Hirebase quota period mismatch';
  END IF;

  -- A confirmed provider quota exhaustion remains authoritative.
  IF v_exhausted THEN
    UPDATE public.hirebase_quota_reservations
    SET
      settled = true,
      actual = p_actual,
      settled_at = now()
    WHERE reservation_id = p_reservation_id;

    RETURN v_consumed;
  END IF;

  IF v_consumed < p_reserved THEN
    RAISE EXCEPTION
      'Hirebase quota reservation exceeds recorded usage';
  END IF;

  -- Release only the unused portion of this reservation.
  v_new_consumed :=
    v_consumed - (p_reserved - p_actual);

  UPDATE public.hirebase_sync_state
  SET
    jobs_consumed = v_new_consumed,
    updated_at = now()
  WHERE source = 'hirebase';

  UPDATE public.hirebase_quota_reservations
  SET
    settled = true,
    actual = p_actual,
    settled_at = now()
  WHERE reservation_id = p_reservation_id;

  RETURN v_new_consumed;
END;
$$;


-- =========================================================
-- 6. PROVIDER-CONFIRMED QUOTA EXHAUSTION
-- =========================================================

CREATE OR REPLACE FUNCTION public.mark_hirebase_quota_exhausted(
  p_period_start date,
  p_monthly_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_period_start date;
  v_consumed integer;
BEGIN
  IF p_period_start IS NULL
     OR p_monthly_limit IS NULL
     OR p_monthly_limit <= 0 THEN
    RAISE EXCEPTION
      'Invalid Hirebase quota exhaustion parameters';
  END IF;

  INSERT INTO public.hirebase_sync_state (
    source,
    period_start,
    jobs_consumed
  )
  VALUES (
    'hirebase',
    p_period_start,
    0
  )
  ON CONFLICT (source) DO NOTHING;

  SELECT
    period_start,
    jobs_consumed
  INTO
    v_period_start,
    v_consumed
  FROM public.hirebase_sync_state
  WHERE source = 'hirebase'
  FOR UPDATE;

  -- Ignore an exhaustion report from an older month.
  IF v_period_start > p_period_start THEN
    RETURN v_consumed;
  END IF;

  UPDATE public.hirebase_sync_state
  SET
    period_start = p_period_start,
    jobs_consumed = p_monthly_limit,
    quota_exhausted = true,
    updated_at = now()
  WHERE source = 'hirebase';

  RETURN p_monthly_limit;
END;
$$;


-- =========================================================
-- 7. FUNCTION PERMISSIONS
-- =========================================================

REVOKE ALL ON FUNCTION
  public.reserve_hirebase_quota(uuid, date, integer, integer)
  FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
  public.settle_hirebase_quota(uuid, date, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION
  public.mark_hirebase_quota_exhausted(date, integer)
  FROM PUBLIC, anon, authenticated;


GRANT EXECUTE ON FUNCTION
  public.reserve_hirebase_quota(uuid, date, integer, integer)
  TO service_role;

GRANT EXECUTE ON FUNCTION
  public.settle_hirebase_quota(uuid, date, integer, integer, integer)
  TO service_role;

GRANT EXECUTE ON FUNCTION
  public.mark_hirebase_quota_exhausted(date, integer)
  TO service_role;
