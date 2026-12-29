/**
 * Public settings endpoint — no auth required.
 * Returns only the settings that are safe to expose publicly.
 */
import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { portalSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { FIXED_FEE_KEY, loadFeeContext } from "../lib/membership-fees";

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

export const SITE_CONTENT_DEFAULTS: Record<string, string> = {
  active_curriculum_year:       "2027-28",
  active_curriculum_years_list: "2026-2027,2027-2028",
  stripe_membership_fee:        "",
  stripe_course_fee:            "",
  bag_supplies_fee:             "11",
  registration_curriculum_year: "2027-2028",
  registration_open_date:       "",
  registration_close_date:      "",
  session_start_date:           "",
  session_end_date:             "",
  home_hero_headline:           "Rooted in Tradition, Growing in Wisdom.",
  home_hero_subtitle:           "Empowering the next generation with cultural knowledge, spiritual values, and a profound understanding of Sanatana Dharma.",
  home_cta_title:               "Ready to join the Gurukul family?",
  home_cta_subtitle:            "Enroll today and give your child the gift of cultural heritage.",
  about_header_desc:            "Preserving and passing on the rich heritage of Sanatana Dharma to the next generation.",
  about_mission_p1:             "The Bhartiya Hindu Temple Gurukul is dedicated to providing a nurturing environment where children can learn, appreciate, and practice the values, culture, and traditions of Sanatana Dharma.",
  about_mission_p2:             "We believe that early exposure to our spiritual heritage builds character, instills confidence, and creates a strong foundation for a meaningful life.",
  about_core_values:            "Dharma (Righteousness & Duty)\nVidya (True Knowledge)\nSeva (Selfless Service)\nBhakti (Devotion)",
  contact_header_desc:          "We are here to answer your questions and welcome you to our community.",
  contact_address:              "3671 Hyatts Rd\nPowell, OH 43065",
  contact_phone:                "(740) 369-0717",
  contact_email:                "gurukul@bhtohio.org",
  footer_tagline:               "Nurturing the next generation with the profound wisdom, culture, and values of Sanatana Dharma in a welcoming community environment.",
  footer_facebook_url:          "",
  footer_instagram_url:         "",
};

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

export default router;
