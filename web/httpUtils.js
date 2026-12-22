import { createHmac, timingSafeEqual } from "node:crypto";

export function parseCookies(header) {
  const result = {};

  if (!header || typeof header !== "string") return result;

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;

    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) continue;

    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }

  return result;
}

export function serializeCookie(name, value, {
  maxAge,
  httpOnly = true,
  sameSite = "Strict",
  path = "/",
  secure = false,
} = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];

  if (maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");

  return parts.join("; ");
}

export function timingSafeStringEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;

  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) return false;

  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function signValue(value, secret) {
  const signature = createHmac("sha256", secret).update(String(value)).digest("base64url");
  return `${value}.${signature}`;
}

export function verifySignedValue(signedValue, secret) {
  if (typeof signedValue !== "string") return null;

  const separator = signedValue.lastIndexOf(".");
  if (separator <= 0) return null;

  const value = signedValue.slice(0, separator);
  const providedSignature = signedValue.slice(separator + 1);
  const expectedSignature = createHmac("sha256", secret).update(value).digest("base64url");

  if (!timingSafeStringEqual(providedSignature, expectedSignature)) return null;

  return value;
}

export function getClientIp(req) {
  const raw = req.ip || req.socket?.remoteAddress || "unknown";
  return String(raw).replace(/^::ffff:/, "");
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
