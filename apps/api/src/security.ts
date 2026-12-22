/**
 * Password hashing and opaque-token helpers (Phase 4 T2).
 *
 * DESIGN DEVIATION: the design specifies Argon2id
 * (PHASE4_DB_SCHEMA users.password_hash, PHASE4_SECURITY_AND_RIGHTS §3),
 * but Node's standard library has no Argon2id and adding an external
 * dependency requires a license review first (AGENT_INSTRUCTIONS §3).
 * Instead of silently weakening the KDF, passwords are hashed with
 * scrypt (node:crypto) at strong parameters. The stored format is
 * self-describing ("scrypt$N$r$p$salt$hash", base64url) so a future
 * Argon2id implementation can be added as a second prefix and hashes
 * upgraded transparently at login (see needsRehash). Plaintext
 * passwords are never stored or logged.
 */
import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";

const SCRYPT_N = 65536;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLen: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    scrypt(
      password,
      salt,
      keyLen,
      { ...params, maxmem: 256 * 1024 * 1024 },
      (err, derived) => (err ? reject(err) : resolvePromise(derived)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const derived = await scryptAsync(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/** Verify against a stored hash. Unknown algorithms fail closed. */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts[0] !== "scrypt" || parts.length !== 6) return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0)) return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (salt.length === 0 || expected.length === 0) return false;
  const derived = await scryptAsync(password, salt, expected.length, { N, r, p });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** True when the stored hash should be upgraded at next login
 *  (different algorithm prefix, e.g. future Argon2id, or weaker params). */
export function needsRehash(stored: string): boolean {
  const parts = stored.split("$");
  if (parts[0] !== "scrypt" || parts.length !== 6) return true;
  return (
    Number(parts[1]) !== SCRYPT_N ||
    Number(parts[2]) !== SCRYPT_R ||
    Number(parts[3]) !== SCRYPT_P
  );
}

/** A valid-format hash of a random password, for timing-equalized
 *  verification when the username does not exist. Computed lazily. */
let dummyHash: Promise<string> | null = null;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("base64url"));
  return dummyHash;
}

/** Opaque high-entropy token (session / invite / unlisted / CSRF). */
export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Tokens are stored only as SHA-256 hashes (they are high-entropy,
 *  so a fast hash is appropriate; passwords use scrypt above). */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenHashEquals(storedHash: string, presentedToken: string): boolean {
  const a = Buffer.from(storedHash, "hex");
  const b = Buffer.from(hashToken(presentedToken), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newId(): string {
  return randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isoAfterDays(days: number, from = new Date()): string {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}
