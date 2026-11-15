import assert from "node:assert/strict";
import { test } from "node:test";
import { decryptSecret, encryptSecret } from "./secret-box.ts";

test("stored secrets round-trip and never contain the plaintext", () => {
  const stored = encryptSecret("app password 123", "session-secret", "smtp-password");
  assert.doesNotMatch(stored, /app password/);
  assert.equal(decryptSecret(stored, "session-secret", "smtp-password"), "app password 123");
  // A fresh random IV each time.
  assert.notEqual(encryptSecret("same", "s", "p"), encryptSecret("same", "s", "p"));
});

test("a different SESSION_SECRET, a different purpose, or tampering cannot read the secret", () => {
  const stored = encryptSecret("app password 123", "session-secret", "smtp-password");
  assert.equal(decryptSecret(stored, "other-secret", "smtp-password"), null);
  assert.equal(decryptSecret(stored, "session-secret", "other-purpose"), null);
  const parts = stored.split(":");
  parts[3] = Buffer.from("tampered").toString("base64url");
  assert.equal(decryptSecret(parts.join(":"), "session-secret", "smtp-password"), null);
  assert.equal(decryptSecret("not-a-secret", "session-secret", "smtp-password"), null);
});
