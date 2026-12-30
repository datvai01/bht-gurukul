import type { RequestHandler } from "express";
import { accessFor } from "../../lib/admin-access";
import { isSameOriginRequest } from "../../lib/admin-session";
import { loadStaff, rememberStaff } from "../../lib/staff-session";
import { WRONG_ORIGIN, sendFailure } from "../../lib/failure";

/**
 * Runs before every /api/admin route: works out who is signed in from the signed cookies and
 * refuses the request unless lib/admin-access.ts allows that role. Nothing the browser says about
 * itself (headers, body) is used as identity.
 */
export const adminGate: RequestHandler = async (req, res, next) => {
  for (const name of ["x-user-role", "x-user-email", "x-user-phone", "x-user-name"]) delete req.headers[name];
  try {
    const access = accessFor(req.method, req.path);
    const staff = await loadStaff(req);
    if (staff) rememberStaff(req, staff);
    if (access === "public") return next();
    if (!staff) {
      res.status(401).json({ error: "Please sign in to continue.", code: "session-required" });
      return;
    }
    if (!access.includes(staff.role)) {
      res.status(403).json({ error: "Your role does not allow this. Ask an administrator if you need access." });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD" && !isSameOriginRequest(req)) {
      res.status(403).json({ error: WRONG_ORIGIN });
      return;
    }
    next();
  } catch (err) {
    sendFailure(req, res, err, "We could not check your sign-in.");
  }
};
