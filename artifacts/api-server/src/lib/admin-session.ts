import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { db } from "@workspace/db";
import { adminUsersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

const COOKIE_NAME = "admin_session";
// Admin sessions last two hours from sign-in; after that the admin signs in again.
export const SESSION_SECONDS = 2 * 60 * 60;

export interface VerifiedAdmin {
  id: number;
  name: string;
  role: "admin" | "super_admin";
}

/** Admins, plus the operations managers who run Student and Member Management. */
export interface VerifiedOfficeStaff {
  id: number;
  name: string;
  role: VerifiedAdmin["role"] | "operations_manager";
}

function sessionSecret(): string | null {
  return process.env.SESSION_SECRET || null;
}

function signature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function cookieValue(req: Request): string | null {
  const cookies = req.headers.cookie?.split(";") ?? [];
  const entry = cookies.map(value => value.trim()).find(value => value.startsWith(`${COOKIE_NAME}=`));
  return entry ? entry.slice(COOKIE_NAME.length + 1) : null;
}

/** Issues the signed session cookie and returns when it expires. */
export function setAdminSessionCookie(res: Response, adminId: number): Date {
  const secret = sessionSecret();
  if (!secret) throw new Error("SESSION_SECRET is not configured");
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = Buffer.from(JSON.stringify({ adminId, expiresAt })).toString("base64url");
  const token = `${payload}.${signature(payload, secret)}`;
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.append("Set-Cookie", `${COOKIE_NAME}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${SESSION_SECONDS}${secure}`);
  return new Date(expiresAt * 1000);
}

export function clearAdminSessionCookie(res: Response): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.append("Set-Cookie", `${COOKIE_NAME}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
}

export function isSameOriginRequest(req: Request): boolean {
  const originHeader = req.get("origin");
  const refererHeader = req.get("referer");
  const source = originHeader || refererHeader;
  const host = req.get("host");
  if (!source || !host) return false;

  try {
    const sourceUrl = new URL(source);
    const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const requestProtocol = forwardedProto || req.protocol;
    return sourceUrl.host === host && sourceUrl.protocol === `${requestProtocol}:`;
  } catch {
    return false;
  }
}

/** The admin_users id in a valid, unexpired session cookie. The account itself is not checked. */
export function readAdminSession(req: Request): number | null {
  const secret = sessionSecret();
  const token = cookieValue(req);
  if (!secret || !token) return null;

  const [payload, suppliedSignature, extra] = token.split(".");
  if (!payload || !suppliedSignature || extra !== undefined) return null;
  const expectedSignature = signature(payload, secret);
  const expectedBuffer = Buffer.from(expectedSignature);
  const suppliedBuffer = Buffer.from(suppliedSignature);
  if (
    expectedBuffer.length !== suppliedBuffer.length ||
    !timingSafeEqual(expectedBuffer, suppliedBuffer)
  ) return null;

  let claims: { adminId?: unknown; expiresAt?: unknown };
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !Number.isSafeInteger(claims.adminId) ||
    typeof claims.expiresAt !== "number" ||
    claims.expiresAt <= Math.floor(Date.now() / 1000)
  ) return null;
  return claims.adminId as number;
}

async function activeAccount(req: Request) {
  const adminId = readAdminSession(req);
  if (adminId === null) return null;

  const [admin] = await db
    .select({
      id: adminUsersTable.id,
      name: adminUsersTable.name,
      role: adminUsersTable.role,
      status: adminUsersTable.status,
    })
    .from(adminUsersTable)
    .where(eq(adminUsersTable.id, adminId))
    .limit(1);

  return admin?.status === "active" ? admin : null;
}

export async function getVerifiedAdmin(req: Request): Promise<VerifiedAdmin | null> {
  const account = await activeAccount(req);
  if (!account || (account.role !== "admin" && account.role !== "super_admin")) return null;
  return { id: account.id, name: account.name, role: account.role };
}

/** For everyday work on students and members. Deleting, merging, bulk changes and email need getVerifiedAdmin. */
export async function getVerifiedOfficeStaff(req: Request): Promise<VerifiedOfficeStaff | null> {
  const account = await activeAccount(req);
  if (!account || (account.role !== "admin" && account.role !== "super_admin" && account.role !== "operations_manager")) return null;
  return { id: account.id, name: account.name, role: account.role };
}
