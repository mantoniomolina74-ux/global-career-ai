import { supabaseServer } from "@/lib/supabase-server";

/**
 * ============================================================
 * GLOBAL CAREER AI V1.0
 * Premium Subscription Access
 * ============================================================
 *
 * Purpose:
 * Centralize persisted Premium access validation and
 * development-only controlled test access.
 *
 * Commercial access still requires:
 * - A real premium_subscriptions row.
 * - Matching authenticated user_id.
 * - Active subscription status.
 * - Valid, non-expired current_period_end.
 *
 * Test access:
 * - Development environment only.
 * - Requires PREMIUM_TEST_ACCESS=true.
 * - Never creates or modifies subscriptions.
 * - Never grants access in production.
 *
 * ============================================================
 */

export type PremiumPlan =
  | "monthly"
  | "six_months"
  | "annual";

export type PremiumAccessResult = {
  hasAccess: boolean;
  plan?: PremiumPlan;
  status?: string;
  currentPeriodStart?: string | null;
  currentPeriodEnd?: string | null;
};

const ACTIVE_STATUS = "active";

export function isPremiumTestAccessEnabled(): boolean {
  return (
    process.env.NODE_ENV === "development" &&
    process.env.PREMIUM_TEST_ACCESS === "true"
  );
}

export async function getPremiumAccess(
  userId: string
): Promise<PremiumAccessResult> {
  const { data, error } = await supabaseServer
    .from("premium_subscriptions")
    .select(
      `
        plan,
        status,
        current_period_start,
        current_period_end
      `
    )
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Error verificando acceso Premium: ${error.message}`
    );
  }

  if (!data) {
    return {
      hasAccess: false,
    };
  }

  const currentPeriodEnd = data.current_period_end
    ? new Date(data.current_period_end)
    : null;

  const periodIsValid =
    currentPeriodEnd !== null &&
    !Number.isNaN(currentPeriodEnd.getTime()) &&
    currentPeriodEnd.getTime() > Date.now();

  const hasAccess =
    data.status === ACTIVE_STATUS &&
    periodIsValid;

  return {
    hasAccess,
    plan: data.plan as PremiumPlan,
    status: data.status,
    currentPeriodStart: data.current_period_start,
    currentPeriodEnd: data.current_period_end,
  };
}

export async function hasPremiumAccess(
  userId: string
): Promise<boolean> {
  if (!userId.trim()) {
    return false;
  }

  const subscriptionAccess = await getPremiumAccess(userId);

  return (
    subscriptionAccess.hasAccess ||
    isPremiumTestAccessEnabled()
  );
}

export async function requirePremiumAccess(
  userId: string
): Promise<PremiumAccessResult> {
  const access = await getPremiumAccess(userId);

  if (access.hasAccess) {
    return access;
  }

  if (userId.trim() && isPremiumTestAccessEnabled()) {
    return {
      hasAccess: true,
      status: "test",
    };
  }

  throw new Error("Premium access required");
}