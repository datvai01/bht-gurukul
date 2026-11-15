import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { adminUsersTable } from "./gurukul";

// ─── Email (SMTP) settings ───────────────────────────────────────────────────
// Single row (id = 1), managed by the super admin in Settings → Email. Kept out of
// portal_settings so it is never returned by the general settings endpoints. The SMTP password
// is stored encrypted (AES-256-GCM with a key derived from SESSION_SECRET).

export const emailSettingsTable = pgTable("email_settings", {
  id:                    integer("id").primaryKey(),
  enabled:               boolean("enabled").notNull().default(false),
  smtpHost:              text("smtp_host").notNull().default(""),
  smtpPort:              integer("smtp_port").notNull().default(587),
  smtpSecure:            boolean("smtp_secure").notNull().default(false), // true = SSL/TLS (465), false = STARTTLS
  smtpUser:              text("smtp_user").notNull().default(""),
  smtpPasswordEncrypted: text("smtp_password_encrypted"),
  fromEmail:             text("from_email").notNull().default(""),
  fromName:              text("from_name").notNull().default("BHT Gurukul"),
  updatedByAdminId:      integer("updated_by_admin_id").references(() => adminUsersTable.id, { onDelete: "set null" }),
  updatedByName:         text("updated_by_name"),
  updatedAt:             timestamp("updated_at").notNull().defaultNow(),
});

export type EmailSettings = typeof emailSettingsTable.$inferSelect;
