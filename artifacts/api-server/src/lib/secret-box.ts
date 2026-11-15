/**
 * Encrypts small secrets (such as the SMTP password) for storage in the database, using
 * AES-256-GCM with a key derived from SESSION_SECRET. Changing SESSION_SECRET makes stored
 * secrets unreadable; they must then be entered again.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const VERSION = "v1";

function keyFor(secret: string, purpose: string): Buffer {
  return createHash("sha256").update(`gurukul-secret-box-${VERSION}\0${purpose}\0${secret}`).digest();
}

export function encryptSecret(plaintext: string, secret: string, purpose: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret, purpose), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(":");
}

/** Returns null when the value was not produced with this secret and purpose, or was altered. */
export function decryptSecret(stored: string, secret: string, purpose: string): string | null {
  const [version, iv, tag, ciphertext, extra] = stored.split(":");
  if (version !== VERSION || !iv || !tag || ciphertext === undefined || extra !== undefined) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret, purpose), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
