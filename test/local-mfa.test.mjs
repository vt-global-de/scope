import assert from "node:assert/strict";
import test from "node:test";
import { createLocalMfa, encodeBase32, mfaSetupUri, recoveryHash, totpCode } from "../src/local-mfa.mjs";

test("generates authenticator codes using the RFC 6238 SHA-1 vectors", () => {
  const secret = Buffer.from("12345678901234567890");
  assert.equal(encodeBase32(secret), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(totpCode(secret, 1, 8), "94287082");
  assert.equal(totpCode(secret, 37_037_036, 8), "07081804");
});

test("encodes the account and issuer as a Google Authenticator-compatible setup URI", () => {
  const key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const uri = new URL(mfaSetupUri(key, "scope-admin", "Scope (dev.example.test)"));
  assert.equal(uri.protocol, "otpauth:");
  assert.equal(uri.hostname, "totp");
  assert.equal(decodeURIComponent(uri.pathname), "/Scope (dev.example.test):scope-admin");
  assert.deepEqual(Object.fromEntries(uri.searchParams), {
    secret: key, issuer: "Scope (dev.example.test)", algorithm: "SHA1", digits: "6", period: "30"
  });
});

test("binds enrollment to the session, password and expiry while keeping secrets encrypted", () => {
  let time = 1_800_000_000_000;
  const mfa = createLocalMfa("01".repeat(32), () => time);
  const user = { id: 21, username: "test-user", passwordHash: "test-password-hash" };
  const result = mfa.enroll(user, "session-a");
  assert.match(result.qrCode, /^data:image\/gif;base64,/);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...result.secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g).map((value) => parseInt(value, 2)));
  const code = totpCode(secret, time / 30_000);
  assert.equal(mfa.confirm(user, "session-b", result.token, code), null);
  assert.equal(mfa.confirm({ ...user, passwordHash: "new" }, "session-a", result.token, code), null);
  const enrollment = mfa.confirm(user, "session-a", result.token, code);
  assert.ok(enrollment);
  assert.equal(enrollment.sealed.includes(result.secret), false);
  assert.equal(enrollment.hashes.length, 10);
  const account = { ...user, mfaSecret: enrollment.sealed };
  assert.deepEqual(mfa.verify(account, code), { step: enrollment.step });
  assert.deepEqual(mfa.verify(account, enrollment.recoveryCodes[0]), { recoveryHash: recoveryHash(enrollment.recoveryCodes[0]) });
  assert.equal(mfa.verify({ ...account, id: 22 }, code), null);
  assert.equal(createLocalMfa("").verify(account, code), null);
  assert.equal(createLocalMfa("02".repeat(32)).verify(account, code), null);
  time += 10 * 60_000;
  assert.equal(mfa.confirm(user, "session-a", result.token, totpCode(secret, time / 30_000)), null);
});
