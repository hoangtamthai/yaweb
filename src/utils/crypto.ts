import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { ENV } from "./env.js";
import { VaultError } from "./error.js";

export function hashSHA256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const serialized = entries.map(
    ([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`,
  );
  return `{${serialized.join(",")}}`;
}

export function canonicalHash(value: unknown): string {
  return hashSHA256(canonicalJson(value));
}

export function signReceiptPayload(
  payload: unknown,
  secret: string = ENV.VAULT_ENCRYPTION_KEY,
): string {
  return createHmac("sha256", secret)
    .update(canonicalJson(payload))
    .digest("hex");
}

export function verifyReceiptSignature(
  payload: unknown,
  signature: string,
  secret: string = ENV.VAULT_ENCRYPTION_KEY,
): boolean {
  const expected = signReceiptPayload(payload, secret);
  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function deriveKey32(rawKey: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(rawKey)) {
    return Buffer.from(rawKey, "hex");
  }
  return createHash("sha256").update(rawKey).digest();
}

export function encryptVaultSecret(
  plaintext: string,
  keyInput: string = ENV.VAULT_ENCRYPTION_KEY,
): string {
  const key = deriveKey32(keyInput);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}.${tag.toString("hex")}.${encrypted.toString("hex")}`;
}

export function decryptVaultSecret(
  encoded: string,
  keyInput: string = ENV.VAULT_ENCRYPTION_KEY,
): string {
  const parts = encoded.split(".");
  if (parts.length !== 3) {
    throw new VaultError("Malformed encrypted secret format");
  }
  const [ivHex, tagHex, dataHex] = parts;
  if (!ivHex || !tagHex || dataHex === undefined) {
    throw new VaultError("Incomplete encrypted secret payload");
  }
  try {
    const key = deriveKey32(keyInput);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(ivHex, "hex"),
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch (err) {
    throw new VaultError(
      `Failed to decrypt secret: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
