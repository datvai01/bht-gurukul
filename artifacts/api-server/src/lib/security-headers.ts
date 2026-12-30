/**
 * Tells browsers what this website may do, so that a page showing harmful content cannot load
 * outside scripts, send data elsewhere, or be placed inside another website.
 *
 * When a page needs a new outside service (a map, a video, a payment form), add its address here;
 * otherwise the browser blocks it and says so in its console.
 */
import type { RequestHandler } from "express";

const CONTENT_POLICY = Object.entries({
  "default-src": "'self'",
  "script-src": "'self' https://js.stripe.com",
  "style-src": "'self' 'unsafe-inline' https://fonts.googleapis.com", // charts and animations set inline styles
  "font-src": "'self' data: https://fonts.gstatic.com",
  "img-src": "'self' data: blob:",
  "connect-src": "'self' https://api.stripe.com",
  "frame-src": "'self' https://www.google.com https://js.stripe.com https://hooks.stripe.com", // map on Contact, card form
  "object-src": "'none'",
  "base-uri": "'self'",
  "form-action": "'self'",
  "frame-ancestors": "'none'",
}).map(([rule, sources]) => `${rule} ${sources}`).join("; ");

export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader("Content-Security-Policy", CONTENT_POLICY);
  res.setHeader("X-Frame-Options", "DENY"); // the same as frame-ancestors, for older browsers
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin"); // never sends a survey link to another website
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  // Browsers that have visited once use HTTPS only, for a year.
  if (process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
};
