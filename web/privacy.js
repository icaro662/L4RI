/**
 * Privacy helpers for deriving anonymous, non-reversible client identifiers.
 * Raw IP addresses must never be persisted or returned by the application.
 */
import { createHmac, randomBytes } from "node:crypto";

export function normalizeIp(ip) {
  const value = String(ip ?? "").trim().replace(/^::ffff:/i, "");
  return value || "unknown";
}

export function deriveIpKey(ip, secret, purpose = "upload-rate-limit") {
  return createHmac("sha256", String(secret || ""))
    .update(`${purpose}:${normalizeIp(ip)}`)
    .digest("hex");
}

export function createOpaqueId() {
  return randomBytes(9).toString("hex");
}
