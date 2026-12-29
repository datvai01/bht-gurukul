/**
 * The Gurukul policies parents agree to when registering. Administrators edit them in
 * Settings → Policies (setting `gurukul_policies`); until then the starter text below is shown.
 *
 * Plain text only: a line starting with "# " is a heading, "- " is a bullet, and anything else is
 * a paragraph. The website renders it as text, so no HTML from this setting is ever interpreted.
 */
import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { portalSettingsTable } from "@workspace/db/schema";

export const POLICIES_KEY = "gurukul_policies";
export const MAX_POLICIES_LENGTH = 20_000;

export const DEFAULT_POLICIES = `These policies apply to every student and family of the Bhartiya Hindu Temple (BHT) Gurukul. By registering a student, the parent agrees to them for the academic year.

# Registration and membership
- Every student is registered under a parent who is a BHT member.
- Temple membership is valid through December 31 and is renewed each calendar year.
- Students must be at least 6 years old on the first day of the session.
- Please give accurate information, and tell the Gurukul Administration when your phone number, email or home address changes.
- After a registration is submitted, courses cannot be added, removed or replaced on the website. Please ask the Gurukul Administration for any change.

# Attendance
- Students are expected to attend every class and to arrive on time.
- If a student will be absent or late, please tell the teacher or the Gurukul Administration in advance.
- If a student misses several classes, the teacher may contact the family to plan how to catch up.
- Parents are responsible for bringing students to class and picking them up on time.

# Code of conduct
- Students, parents, teachers and volunteers treat each other, and the temple, with respect.
- Please follow the temple's rules, including dressing modestly and removing shoes where asked.
- Bullying, harassment and unsafe behavior are not accepted.
- Phones and other devices stay silent and put away during class unless the teacher asks for them.
- If there is a concern, the teacher first speaks with the family. The Gurukul Administration decides on repeated or serious concerns, which may include ending the registration.

# Fees and payment
- The fees are shown before a registration is submitted: course fees, the annual temple membership for new and renewing members, and a one-time Bag & Supplies fee for new students.
- Payment is not needed to submit a registration, but the balance stays due until it is paid.
- New members show a photo ID at the Temple Administration Desk to validate their membership, and pay there by Zelle, check or cash. Validated members can pay online or at the desk.
- For questions about refunds, discounts or difficulty paying, please contact the Gurukul Administration.

# Health, safety and privacy
- Please tell the Gurukul Administration about allergies or medical needs the teacher should know about.
- Please keep students at home when they are unwell.
- The information you provide is used to run the Gurukul and your temple membership.
- If you do not want your child to appear in Gurukul photos, please tell the Gurukul Administration in writing.

# Changes to these policies
The Gurukul Administration may update these policies. The current version is always on this page.`;

/** The policies parents see now, and when an administrator last changed them (null = starter text). */
export async function loadPolicies(): Promise<{ text: string; updatedAt: Date | null }> {
  const [row] = await db.select({ value: portalSettingsTable.value, updatedAt: portalSettingsTable.updatedAt })
    .from(portalSettingsTable).where(eq(portalSettingsTable.key, POLICIES_KEY));
  return row?.value.trim() ? { text: row.value, updatedAt: row.updatedAt } : { text: DEFAULT_POLICIES, updatedAt: null };
}

/** Returns an error message, or null when the text can be saved. Blank text would leave parents agreeing to nothing. */
export function checkPolicies(text: string): string | null {
  if (!text.trim()) return "The policies cannot be blank: parents agree to them when they register.";
  if (text.length > MAX_POLICIES_LENGTH) return `The policies can be at most ${MAX_POLICIES_LENGTH.toLocaleString("en-US")} characters.`;
  return null;
}
