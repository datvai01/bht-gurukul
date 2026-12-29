import { eq, sql } from "drizzle-orm";
import { membersTable } from "@workspace/db/schema";
import { templeYear } from "./membership";
import { addressColumns, type MemberValues } from "./member-record";

export const genericIdentityError = "We could not verify the information provided. Please check your email address and phone number, use the existing-member flow, or contact the temple office.";
export const identityExistsError = "This mobile number or email address already exists in the BHT database, so a new membership cannot be created. Please use Existing Member, provide different contact information, or contact the Temple administrator.";

// True when the phone or email is already on file anywhere in BHT (members, students, staff, contacts).
export async function hasIdentityCollision(executor: any, phone: string, email: string): Promise<boolean> {
  const result = await executor.execute(sql`
    SELECT 1 FROM (
      SELECT 1 FROM members WHERE
        REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR LOWER(TRIM(COALESCE(email, ''))) = ${email}
      UNION ALL
      SELECT 1 FROM students WHERE
        REGEXP_REPLACE(COALESCE(mother_phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR REGEXP_REPLACE(COALESCE(father_phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR LOWER(TRIM(COALESCE(mother_email, ''))) = ${email}
        OR LOWER(TRIM(COALESCE(father_email, ''))) = ${email}
      UNION ALL
      SELECT 1 FROM teachers WHERE
        REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR LOWER(TRIM(COALESCE(email, ''))) = ${email}
      UNION ALL
      SELECT 1 FROM admin_users WHERE
        REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR LOWER(TRIM(COALESCE(email, ''))) = ${email}
      UNION ALL
      SELECT 1 FROM portal_users WHERE
        REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = ${phone}
      UNION ALL
      SELECT 1 FROM contacts WHERE
        REGEXP_REPLACE(COALESCE(mother_phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR REGEXP_REPLACE(COALESCE(father_phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR REGEXP_REPLACE(COALESCE(sender_phone, ''), '[^0-9]', '', 'g') = ${phone}
        OR LOWER(TRIM(COALESCE(mother_email, ''))) = ${email}
        OR LOWER(TRIM(COALESCE(father_email, ''))) = ${email}
        OR LOWER(TRIM(COALESCE(sender_email, ''))) = ${email}
    ) identity_matches LIMIT 1
  `);
  return result.rows.length > 0;
}

// Serializes member creation for one phone/email until the transaction ends.
export async function lockIdentity(executor: any, phone: string, email: string): Promise<void> {
  const keys = [phone, email].sort();
  for (const key of keys) {
    await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`member-identity:${key}`}))`);
  }
}

export interface NewMemberValues extends MemberValues {
  firstName: string;
  lastName: string;
  name: string;
  email: string;
  phone: string;
  address: string | null;
  employer: string | null;
  isExistingMember: boolean;
  policyAgreed: boolean;
  membershipYear: number | null;
}

// Inserts a member and assigns its stable code (MEM-{year}-{id padded to 4}) in the caller's transaction.
export async function insertMember(tx: any, values: NewMemberValues): Promise<typeof membersTable.$inferSelect> {
  const [row] = await tx.insert(membersTable)
    .values({ ...addressColumns(values.address), createdAt: sql`NOW() AT TIME ZONE 'UTC'`, ...values })
    .returning();
  const code = `MEM-${templeYear(row.createdAt!)}-${String(row.id).padStart(4, "0")}`;
  const [member] = await tx.update(membersTable)
    .set({ memberCode: code })
    .where(eq(membersTable.id, row.id))
    .returning();
  return member;
}
