/**
 * Membership types and fees (Settings → Payments), any admin.
 *
 *   GET    /api/admin/membership-tiers               types, member counts and the registration fee
 *   POST   /api/admin/membership-tiers               add a type
 *   PUT    /api/admin/membership-tiers/registration  which type (or fixed amount) new members pay
 *   PUT    /api/admin/membership-tiers/:id           change a type
 *   DELETE /api/admin/membership-tiers/:id           remove a type no member uses
 *
 * Fees apply to charges created from then on; amounts already recorded are not changed.
 */
import { Router, type IRouter, type Request, type Response } from "express";
import { count, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { membersTable, membershipTiersTable, portalSettingsTable } from "@workspace/db/schema";
import { getVerifiedAdmin, getVerifiedOfficeStaff, isSameOriginRequest } from "../../lib/admin-session";
import { writeAudit } from "../../lib/audit";
import { FIXED_FEE_KEY, REGISTRATION_TIER_KEY, loadFeeContext } from "../../lib/membership-fees";
import { pgErrorInfo } from "../../lib/pg-error";
import { configuredFee } from "../../lib/registration-balance";
import { ADMIN_SIGN_IN, WRONG_ORIGIN, sendGone } from "../../lib/failure";

const router: IRouter = Router();

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  if (req.method !== "GET" && !isSameOriginRequest(req)) {
    res.status(403).json({ error: WRONG_ORIGIN });
    return false;
  }
  if (await getVerifiedAdmin(req)) return true;
  res.status(401).json({ error: ADMIN_SIGN_IN });
  return false;
}

async function feeSettings() {
  const context = await loadFeeContext();
  const counts = await db.select({ tierId: membersTable.tierId, members: count() }).from(membersTable).groupBy(membersTable.tierId);
  return {
    tiers: context.tiers.map(tier => ({
      id: tier.id, name: tier.name, category: tier.category, fee: configuredFee(tier.fee),
      payableWithinYears: tier.payableWithinYears, sortOrder: tier.sortOrder, isActive: tier.isActive,
      memberCount: counts.find(row => row.tierId === tier.id)?.members ?? 0,
    })),
    registrationTierId: context.registrationTier?.id ?? null,
    fixedFee: context.fixedFee,
    registrationFee: context.defaultFee,
  };
}

/** Fee from the form: null when blank, undefined when invalid. */
function parseFee(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  const fee = Number(value);
  return Number.isFinite(fee) && fee >= 0 && fee <= 1_000_000 ? Math.round(fee * 100) / 100 : undefined;
}

function parseTier(body: Record<string, unknown>) {
  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < 2 || name.length > 80) return { error: "Enter a name for the membership type (2 to 80 characters)." };
  if (body.category !== "annual" && body.category !== "lifetime") return { error: "Choose Annual or Permanent." };
  const fee = parseFee(body.fee);
  if (fee === undefined) return { error: "Enter a valid fee, or leave it blank until it is decided." };
  const years = body.category === "lifetime" && body.payableWithinYears !== null && body.payableWithinYears !== "" && body.payableWithinYears !== undefined
    ? Number(body.payableWithinYears) : null;
  if (years !== null && (!Number.isInteger(years) || years < 1 || years > 50)) return { error: "Years to pay must be a whole number from 1 to 50." };
  return { values: {
    name, category: body.category, fee: fee === null ? null : fee.toFixed(2), payableWithinYears: years, isActive: body.isActive !== false,
  } };
}

// Operations managers read the types to fill in the member form; only admins change them.
const duplicateName = (name: string) => `A membership type named "${name}" already exists. Choose another name, or change the existing one.`;
const membersHave = (count: number) => count === 1 ? "1 member has" : `${count} members have`;

router.get("/", async (req, res) => {
  if (!await getVerifiedOfficeStaff(req)) return res.status(401).json({ error: ADMIN_SIGN_IN });
  return res.json(await feeSettings());
});

router.post("/", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const parsed = parseTier(req.body ?? {});
  if (!parsed.values) return void res.status(400).json({ error: parsed.error });
  const context = await loadFeeContext();
  if (context.tiers.some(tier => tier.name.toLowerCase() === parsed.values.name.toLowerCase())) {
    return void res.status(409).json({ error: duplicateName(parsed.values.name) });
  }
  const [created] = await db.insert(membershipTiersTable)
    .values({ ...parsed.values, sortOrder: Math.max(0, ...context.tiers.map(tier => tier.sortOrder)) + 1 }).returning();
  await writeAudit(req, { moduleName: "Settings Management", actionType: "Add", entityName: `Membership type: ${created.name}`, entityId: created.id, newValue: parsed.values });
  res.status(201).json(await feeSettings());
});

router.put("/registration", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { tierId, fixedFee } = (req.body ?? {}) as { tierId?: unknown; fixedFee?: unknown };
  const context = await loadFeeContext();
  const updates: Record<string, string> = {};
  if (tierId === null) {
    const fee = parseFee(fixedFee);
    if (fee === null || fee === undefined) return void res.status(400).json({ error: "Enter the annual fee for new members." });
    updates[REGISTRATION_TIER_KEY] = "";
    updates[FIXED_FEE_KEY] = fee.toFixed(2);
  } else {
    const tier = context.tiers.find(candidate => candidate.id === tierId);
    if (!tier || tier.category !== "annual" || !tier.isActive) return void res.status(400).json({ error: "Choose an active annual membership type." });
    if (configuredFee(tier.fee) === null) return void res.status(400).json({ error: `Set a fee for ${tier.name} first.` });
    updates[REGISTRATION_TIER_KEY] = String(tier.id);
  }
  await db.transaction(async tx => {
    for (const [key, value] of Object.entries(updates)) {
      await tx.insert(portalSettingsTable).values({ key, value })
        .onConflictDoUpdate({ target: portalSettingsTable.key, set: { value, updatedAt: new Date() } });
    }
  });
  const settings = await feeSettings();
  await writeAudit(req, {
    moduleName: "Settings Management", actionType: "Edit", entityName: "New member registration fee", entityId: REGISTRATION_TIER_KEY,
    previousValue: { type: context.registrationTier?.name ?? "Fixed amount", fee: context.defaultFee },
    newValue: { type: settings.tiers.find(tier => tier.id === settings.registrationTierId)?.name ?? "Fixed amount", fee: settings.registrationFee },
  });
  res.json(settings);
});

router.put("/:id", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const parsed = parseTier(req.body ?? {});
  if (!parsed.values) return void res.status(400).json({ error: parsed.error });
  const context = await loadFeeContext();
  const tier = context.tiers.find(candidate => candidate.id === Number(req.params.id));
  if (!tier) return void sendGone(res, "membership type");
  const { values } = parsed;
  if (context.registrationTier?.id === tier.id && (values.fee === null || !values.isActive || values.category !== "annual")) {
    return void res.status(409).json({ error: "New members register with this type. Choose another type for registration before removing its fee or turning it off." });
  }
  if (values.category !== tier.category) {
    const [{ members }] = await db.select({ members: count() }).from(membersTable).where(eq(membersTable.tierId, tier.id));
    if (members) return void res.status(409).json({ error: `${membersHave(members)} this type, so it cannot switch between Annual and Permanent. Add a new type instead.` });
  }
  try {
    await db.update(membershipTiersTable).set(values).where(eq(membershipTiersTable.id, tier.id));
  } catch (err) {
    if (pgErrorInfo(err)?.code === "23505") return void res.status(409).json({ error: duplicateName(parsed.values.name) });
    throw err;
  }
  await writeAudit(req, {
    moduleName: "Settings Management", actionType: "Edit", entityName: `Membership type: ${values.name}`, entityId: tier.id,
    previousValue: { name: tier.name, category: tier.category, fee: tier.fee, payableWithinYears: tier.payableWithinYears, isActive: tier.isActive },
    newValue: values,
  });
  res.json(await feeSettings());
});

router.delete("/:id", async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const context = await loadFeeContext();
  const tier = context.tiers.find(candidate => candidate.id === Number(req.params.id));
  if (!tier) return void sendGone(res, "membership type");
  if (context.registrationTier?.id === tier.id) return void res.status(409).json({ error: "New members register with this type. Choose another type for registration first." });
  const [{ members }] = await db.select({ members: count() }).from(membersTable).where(eq(membersTable.tierId, tier.id));
  if (members) return void res.status(409).json({ error: `${membersHave(members)} this type. Turn it off instead of deleting it.` });
  await db.delete(membershipTiersTable).where(eq(membershipTiersTable.id, tier.id));
  await writeAudit(req, { moduleName: "Settings Management", actionType: "Delete", entityName: `Membership type: ${tier.name}`, entityId: tier.id, previousValue: { fee: tier.fee, category: tier.category } });
  res.json(await feeSettings());
});

export default router;
