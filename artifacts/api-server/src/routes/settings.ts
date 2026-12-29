/**
 * Public settings endpoint — no auth required.
 * Returns only the settings that are safe to expose publicly.
 */
import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { portalSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { FIXED_FEE_KEY, loadFeeContext } from "../lib/membership-fees";
import { loadPolicies } from "../lib/policies";
import { SITE_CONTENT_DEFAULTS } from "../lib/site-content";

const router: IRouter = Router();

const PUBLIC_KEYS = [
  "active_curriculum_year",
  "active_curriculum_years_list",
  "stripe_membership_fee",
  "stripe_course_fee",
  "bag_supplies_fee",
  // ── Registration window ────────────────────────────────────────────────────
  "registration_curriculum_year",
  "registration_open_date",
  "registration_close_date",
  "session_start_date",
  "session_end_date",
  // ── Site content ───────────────────────────────────────────────────────────
  "home_hero_headline",
  "home_hero_subtitle",
  "home_cta_title",
  "home_cta_subtitle",
  "about_header_desc",
  "about_mission_p1",
  "about_mission_p2",
  "about_core_values",
  "contact_header_desc",
  "contact_address",
  "contact_phone",
  "contact_email",
  "footer_tagline",
  "footer_facebook_url",
  "footer_instagram_url",
] as const;

// GET /api/settings — public, returns only safe settings
router.get("/", async (_req, res) => {
  const result: Record<string, string> = { ...SITE_CONTENT_DEFAULTS };
  for (const key of PUBLIC_KEYS) {
    const [row] = await db
      .select()
      .from(portalSettingsTable)
      .where(eq(portalSettingsTable.key, key));
    if (row) result[key] = row.value;
  }
  // The fee new members pay: the registration membership type's fee, or the fixed amount.
  const { defaultFee } = await loadFeeContext();
  result[FIXED_FEE_KEY] = defaultFee === null ? "" : String(defaultFee);
  res.json(result);
});

// GET /api/settings/policies — public: the policies parents agree to when registering
router.get("/policies", async (_req, res) => {
  res.json(await loadPolicies());
});

export default router;
