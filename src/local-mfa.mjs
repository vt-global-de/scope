import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import qrcode from "qrcode-generator";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const enrollmentLifetimeMs = 10 * 60 * 1000;

export function encodeBase32(bytes) {
  let output = "", value = 0, bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; output += alphabet[(value >>> bits) & 31]; }
  }
  return output + (bits ? alphabet[(value << (5 - bits)) & 31] : "");
}

export function totpCode(secret, step, digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).padStart(digits, "0");
}

function findStep(secret, code, now) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / 30_000);
  for (const candidate of [step, step - 1, step + 1]) {
    if (candidate >= 0 && timingSafeEqual(Buffer.from(totpCode(secret, candidate)), Buffer.from(code))) return candidate;
  }
  return null;
}

export function recoveryHash(code) {
  if (typeof code !== "string" || !/^[0-9a-f]{6}(?:-[0-9a-f]{6}){3}$/i.test(code)) return null;
  return createHash("sha256").update(code.toLowerCase()).digest("hex");
}

export function mfaSetupUri(secret, username, issuer = "Scope") {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(username)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function createLocalMfa(value = process.env.SCOPE_MFA_ENCRYPTION_KEY, now = Date.now) {
  const key = typeof value === "string" && /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : null;
  if (value && !key) throw new Error("SCOPE_MFA_ENCRYPTION_KEY must be 64 hexadecimal characters.");

  function seal(data, context) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
  }

  function open(sealed, context) {
    if (!key || typeof sealed !== "string" || sealed.length > 256) return null;
    try {
      const bytes = Buffer.from(sealed, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    } catch { return null; }
  }

  return {
    available: Boolean(key),
    enroll(user, session, issuer) {
      const secret = randomBytes(20);
      const setupKey = encodeBase32(secret);
      const expiry = Buffer.alloc(8);
      expiry.writeBigUInt64BE(BigInt(now() + enrollmentLifetimeMs));
      const qr = qrcode(0, "M");
      qr.addData(mfaSetupUri(setupKey, user.username, issuer));
      qr.make();
      return { secret: setupKey, qrCode: qr.createDataURL(5, 20),
        token: seal(Buffer.concat([expiry, secret]), `enroll:${user.id}:${session}:${user.passwordHash}`) };
    },
    confirm(user, session, token, code) {
      const enrollment = open(token, `enroll:${user.id}:${session}:${user.passwordHash}`);
      if (enrollment?.length !== 28 || enrollment.readBigUInt64BE() <= BigInt(now())) return null;
      const secret = enrollment.subarray(8);
      const step = findStep(secret, code, now());
      if (step === null) return null;
      const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(12).toString("hex").match(/.{6}/g).join("-"));
      return { step, sealed: seal(secret, `totp:${user.id}`), recoveryCodes, hashes: recoveryCodes.map(recoveryHash) };
    },
    verify(user, code) {
      const secret = open(user.mfaSecret, `totp:${user.id}`);
      if (!secret) return null;
      const hash = recoveryHash(code);
      if (hash) return { recoveryHash: hash };
      const step = findStep(secret, code, now());
      return step === null ? null : { step };
    }
  };
}

export function mfaAttemptKey(userId) {
  return createHash("sha256").update(`local-mfa:${userId}`).digest("hex");
}

export async function mfaLimit(database, userId, now = Date.now()) {
  const record = await database.getLoginAttempt(mfaAttemptKey(userId));
  const seconds = Math.ceil(((record?.blockedUntil?.getTime() ?? 0) - now) / 1000);
  return { rateLimited: seconds > 0, retryAfterSeconds: Math.max(0, seconds) };
}

export async function mfaFailure(database, userId) {
  const { blocked, retryAfterSeconds } = await database.recordLoginFailure(mfaAttemptKey(userId), {
    maximumAttempts: 5, windowMs: 15 * 60 * 1000
  });
  return { rateLimited: blocked, retryAfterSeconds };
}
