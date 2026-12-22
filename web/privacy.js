/**
 * Privacy helpers for values exposed by the admin API/UI.
 */
import { createHmac } from "node:crypto";

export function maskIp(ip) {
  const value = String(ip ?? "").trim().replace(/^::ffff:/i, "");
  if (!value || value.toLowerCase() === "unknown") return "unknown";

  if (value.includes(".")) {
    const parts = value.split(".");
    if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
      return `${parts[0]}.${parts[1]}.x.x`;
    }
  }

  if (value.includes(":")) {
    const parts = value.split(":").filter(Boolean);
    if (parts.length >= 2) return `${parts.slice(0, 2).join(":")}:…`;
    return "masked";
  }

  return "masked";
}

export function rateLimitPublicId(kind, rawId, secret) {
  return createHmac("sha256", secret || "")
    .update(`rate-limit:${kind}:${rawId}`)
    .digest("hex")
    .slice(0, 24);
}
