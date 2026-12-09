import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { APP_SECRET } from "./config";

const key = createHash("sha256").update(APP_SECRET).digest();

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64");
}

export function decryptSecret(enc: string): string {
  const buf = Buffer.from(enc, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "The stored secret can't be decrypted on this install — APP_SECRET changed since it was saved. Re-enter the key."
    );
  }
}

export function hmacHex(value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

const B62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function generateApiKey(): string {
  const bytes = randomBytes(36);
  let out = "";
  for (const b of bytes) out += B62[b % 62];
  return `sk-9r-${out}`;
}
