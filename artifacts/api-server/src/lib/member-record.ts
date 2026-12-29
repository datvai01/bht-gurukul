/**
 * Checks and normalizes member details entered by staff: the Add/Edit Member screen and the bulk
 * update file share these rules. A key that is undefined was not provided and is left unchanged;
 * null or blank clears an optional field.
 */
import { membersTable, type MembershipTier } from "@workspace/db/schema";
import { isCompleteAddress, isValidUsStateCode } from "./address";
import { isValidMemberNamePart } from "./member-name";
import { isValidMemberEmail, normalizeMemberPhone } from "./member-phone";
import { templeDate, templeYear } from "./membership";
import { LIFETIME_YEAR } from "./membership-fees";

export type MemberRow = typeof membersTable.$inferSelect;
export type MemberValues = Partial<typeof membersTable.$inferInsert>;

export const MEMBER_FIELDS = [
  "firstName", "lastName", "email", "phone", "employer", "tierId", "membershipYear", "membershipStartDate",
  "addressLine1", "addressLine2", "city", "state", "postalCode",
  "spouseFirstName", "spouseLastName", "spouseEmail", "spousePhone",
  "pledgeAmount", "bylawsAffirmed", "affirmationSignature", "affirmationDate",
] as const;
export type MemberField = typeof MEMBER_FIELDS[number];
export type MemberInput = Partial<Record<MemberField, unknown>>;

export type AddressParts = {
  addressLine1: string | null; addressLine2: string | null; city: string | null; state: string | null; postalCode: string | null;
};
const ADDRESS_KEYS = ["addressLine1", "addressLine2", "city", "state", "postalCode"] as const;

/** Structured columns for a formatted "street, city, ST 12345" address. */
export function addressColumns(address: string | null | undefined): AddressParts & { country?: string } {
  const match = isCompleteAddress(address)
    ? address.trim().match(/^(.+),\s*(.+),\s*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/) : null;
  return match
    ? { addressLine1: match[1].trim(), addressLine2: null, city: match[2].trim(), state: match[3].toUpperCase(), postalCode: match[4], country: "US" }
    : { addressLine1: null, addressLine2: null, city: null, state: null, postalCode: null };
}

/** The address staff see: the structured columns, or the parts of an older single-line address. */
export function memberAddressParts(member: MemberRow): AddressParts {
  if (member.addressLine1) {
    const { addressLine1, addressLine2, city, state, postalCode } = member;
    return { addressLine1, addressLine2, city, state, postalCode };
  }
  const { country: _country, ...parts } = addressColumns(member.address);
  return parts;
}

function text(value: unknown): string | null {
  const cleaned = typeof value === "number" ? String(value) : typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ") : "";
  return cleaned || null;
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function checkMemberInput(
  input: MemberInput,
  { existing, tiers }: { existing: MemberRow | null; tiers: MembershipTier[] },
): { values: MemberValues; errors: Partial<Record<MemberField, string>> } {
  const values: MemberValues = {};
  const errors: Partial<Record<MemberField, string>> = {};
  const given = (field: MemberField) => input[field] !== undefined || (!existing && ["firstName", "lastName", "email", "phone"].includes(field));

  for (const [field, label] of [["firstName", "First name"], ["lastName", "Last name"]] as const) {
    if (!given(field)) continue;
    const value = text(input[field]);
    if (!value) errors[field] = `${label} is required.`;
    else if (!isValidMemberNamePart(value)) errors[field] = `${label} can contain letters, spaces, hyphens and apostrophes only.`;
    else values[field] = value;
  }
  if (values.firstName || values.lastName) {
    const fallback = (existing?.name ?? "").trim().split(/\s+/);
    values.name = `${values.firstName ?? existing?.firstName ?? fallback[0] ?? ""} ${values.lastName ?? existing?.lastName ?? fallback.slice(1).join(" ")}`.trim();
  }
  if (given("email")) {
    const value = text(input.email)?.toLowerCase();
    if (!value) errors.email = "Email is required.";
    else if (!isValidMemberEmail(value)) errors.email = "Enter a valid email address.";
    else values.email = value;
  }
  if (given("phone")) {
    const raw = text(input.phone);
    const value = normalizeMemberPhone(raw);
    if (!raw) errors.phone = "Phone is required.";
    else if (!value) errors.phone = "Enter a 10-digit US phone number, or an India number starting with +91.";
    else values.phone = value;
  }
  for (const [field, label] of [["employer", "Employer"], ["affirmationSignature", "Signature name"]] as const) {
    if (input[field] === undefined) continue;
    const value = text(input[field]);
    if (value && value.length > 120) errors[field] = `${label} is too long (120 characters at most).`;
    else values[field] = value;
  }

  // ── Membership type and year ──
  const existingTier = tiers.find(tier => tier.id === existing?.tierId) ?? null;
  let tier = existingTier;
  if (input.tierId !== undefined) {
    const raw = text(input.tierId);
    tier = raw ? tiers.find(candidate => candidate.id === Number(raw)) ?? null : null;
    if (raw && !tier) errors.tierId = "Choose a membership type from the list.";
    else if (tier && !tier.isActive && tier.id !== existing?.tierId) errors.tierId = `${tier.name} is no longer offered.`;
    else values.tierId = tier?.id ?? null;
  }
  if (tier?.category === "lifetime") {
    // Permanent memberships never expire, whatever year was entered.
    if (existing?.membershipYear !== LIFETIME_YEAR) values.membershipYear = LIFETIME_YEAR;
  } else if (input.membershipYear !== undefined) {
    const raw = text(input.membershipYear);
    const year = Number(raw);
    if (!raw) values.membershipYear = null;
    else if (year === LIFETIME_YEAR && existing?.membershipYear === LIFETIME_YEAR) {
      values.membershipYear = existingTier?.category === "lifetime" ? templeYear() : LIFETIME_YEAR;
    } else if (!Number.isInteger(year) || year < 2000 || year > templeYear() + 1) {
      errors.membershipYear = `Membership year must be between 2000 and ${templeYear() + 1}.`;
    } else values.membershipYear = year;
  } else if (existingTier?.category === "lifetime") {
    values.membershipYear = templeYear(); // moved from a permanent to an annual type
  }

  for (const [field, label] of [["membershipStartDate", "Membership start date"], ["affirmationDate", "Signature date"]] as const) {
    if (input[field] === undefined) continue;
    const value = text(input[field]);
    if (value && (!isIsoDate(value) || value < "1950-01-01")) errors[field] = `${label} must be a valid date (YYYY-MM-DD).`;
    else if (value && value > templeDate()) errors[field] = `${label} cannot be in the future.`;
    else values[field] = value;
  }

  // ── Address: optional, but complete when any part is given ──
  if (ADDRESS_KEYS.some(key => input[key] !== undefined)) {
    const current = existing ? memberAddressParts(existing) : addressColumns(null);
    const next = Object.fromEntries(ADDRESS_KEYS.map(key => [key, input[key] === undefined ? current[key] : text(input[key])])) as AddressParts;
    next.state = next.state?.toUpperCase() ?? null;
    if (next.postalCode && /^\d{3,4}$/.test(next.postalCode)) next.postalCode = next.postalCode.padStart(5, "0"); // Excel drops leading zeros
    if (ADDRESS_KEYS.some(key => next[key] !== (current[key] ?? null))) {
      if (ADDRESS_KEYS.every(key => !next[key])) {
        Object.assign(values, next, { address: null });
      } else {
        if (!next.addressLine1 || next.addressLine1.length < 5 || !/\d/.test(next.addressLine1)) errors.addressLine1 = "Enter a full street address with a number.";
        if (!next.city || next.city.length < 2 || next.city.includes(",")) errors.city = "Enter a valid city.";
        if (!next.state || !isValidUsStateCode(next.state)) errors.state = "Enter a 2-letter US state.";
        if (!next.postalCode || !/^\d{5}(-\d{4})?$/.test(next.postalCode)) errors.postalCode = "Enter a 5-digit ZIP code.";
        const street = [next.addressLine1, next.addressLine2].filter(Boolean).join(", ");
        Object.assign(values, next, { country: "US", address: `${street}, ${next.city}, ${next.state} ${next.postalCode}` });
      }
    }
  }

  // ── Spouse (optional) ──
  for (const [field, label] of [["spouseFirstName", "Spouse first name"], ["spouseLastName", "Spouse last name"]] as const) {
    if (input[field] === undefined) continue;
    const value = text(input[field]);
    if (value && !isValidMemberNamePart(value)) errors[field] = `${label} can contain letters, spaces, hyphens and apostrophes only.`;
    else values[field] = value;
  }
  if (input.spouseEmail !== undefined) {
    const value = text(input.spouseEmail)?.toLowerCase() ?? null;
    if (value && !isValidMemberEmail(value)) errors.spouseEmail = "Enter a valid spouse email address.";
    else values.spouseEmail = value;
  }
  if (input.spousePhone !== undefined) {
    const raw = text(input.spousePhone);
    const value = raw ? normalizeMemberPhone(raw) : null;
    if (raw && !value) errors.spousePhone = "Enter a valid spouse phone number.";
    else values.spousePhone = value;
  }

  // ── Membership form ──
  if (input.pledgeAmount !== undefined) {
    const raw = text(input.pledgeAmount)?.replace(/[$,\s]/g, "") ?? "";
    const amount = Number(raw);
    if (raw && (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000)) errors.pledgeAmount = "Enter a valid pledge amount.";
    else values.pledgeAmount = raw ? amount.toFixed(2) : null;
  }
  if (input.bylawsAffirmed !== undefined) {
    const value = input.bylawsAffirmed;
    if (value !== null && value !== "" && typeof value !== "boolean") errors.bylawsAffirmed = "Answer Yes or No.";
    else values.bylawsAffirmed = typeof value === "boolean" ? value : null;
  }
  return { values, errors };
}

/**
 * created_at is the effective start of the membership, so a member added with a past membership
 * year starts in that year (and is not shown as active this year).
 */
export function effectiveStart(membershipYear: number | null | undefined): { createdAt?: Date } {
  return membershipYear && membershipYear < templeYear() ? { createdAt: new Date(Date.UTC(membershipYear, 0, 1, 17)) } : {};
}
