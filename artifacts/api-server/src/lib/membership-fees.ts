/**
 * Membership fees are configured by the administrator per membership type (membership_tiers) in
 * Settings → Payments. The type chosen there for online registration decides the fee for new
 * members; without one, the fixed annual fee setting (stripe_membership_fee) is used.
 */
import { asc, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import { membershipTiersTable, portalSettingsTable, type MembershipTier } from "@workspace/db/schema";
import { configuredFee } from "./registration-balance";

export const FIXED_FEE_KEY = "stripe_membership_fee";
export const REGISTRATION_TIER_KEY = "registration_membership_tier_id";
/** Permanent (lifetime) types never expire: members.membership_year is set to this year. */
export const LIFETIME_YEAR = 2099;

export type FeeContext = {
  tiers: MembershipTier[];
  registrationTier: MembershipTier | null;
  fixedFee: number | null;
  /** Annual fee for new members and for members without a type of their own. */
  defaultFee: number | null;
};

export async function loadFeeContext(executor: Pick<typeof db, "select"> = db): Promise<FeeContext> {
  const tiers = await executor.select().from(membershipTiersTable)
    .orderBy(asc(membershipTiersTable.sortOrder), asc(membershipTiersTable.id));
  const settings = await executor.select().from(portalSettingsTable)
    .where(inArray(portalSettingsTable.key, [FIXED_FEE_KEY, REGISTRATION_TIER_KEY]));
  const setting = (key: string) => settings.find(row => row.key === key)?.value?.trim() ?? "";
  const fixedFee = configuredFee(setting(FIXED_FEE_KEY));
  const tierId = Number(setting(REGISTRATION_TIER_KEY));
  const registrationTier = tiers.find(tier => tier.id === tierId && tier.category === "annual" && tier.isActive) ?? null;
  return { tiers, registrationTier, fixedFee, defaultFee: registrationTier ? configuredFee(registrationTier.fee) : fixedFee };
}

/** Annual fee for one member: their annual type's fee, or the default when that is not set. */
export function annualFeeForMember(context: FeeContext, tierId: number | null | undefined): number | null {
  const tier = context.tiers.find(candidate => candidate.id === tierId);
  return tier?.category === "annual" ? configuredFee(tier.fee) ?? context.defaultFee : context.defaultFee;
}

/** Amount to suggest when staff record a payment: the pledge or permanent fee, else the annual fee. */
export function suggestedFeeForMember(
  context: FeeContext,
  member: { tierId: number | null; pledgeAmount: string | null },
): number | null {
  const tier = context.tiers.find(candidate => candidate.id === member.tierId);
  return tier?.category === "lifetime"
    ? configuredFee(member.pledgeAmount) ?? configuredFee(tier.fee)
    : annualFeeForMember(context, member.tierId);
}
