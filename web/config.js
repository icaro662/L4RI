/**
 * Runtime configuration for the web upload/admin server.
 * Values are read from process.env at call time so dotenv is always loaded first.
 */
import path from "node:path";

function parseInteger(value, fallback, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = value === undefined || value === null || String(value).trim() === ""
    ? String(fallback)
    : String(value).trim();

  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer.`);
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }

  return parsed;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

export function getWebConfig() {
  const minBytes = parseInteger(process.env.UPLOAD_MIN_BYTES, 350 * 1024 ** 2, "UPLOAD_MIN_BYTES", { min: 1 });
  const maxBytes = parseInteger(process.env.UPLOAD_MAX_BYTES, 3 * 1024 ** 3, "UPLOAD_MAX_BYTES", { min: 1 });

  if (minBytes > maxBytes) {
    throw new Error("UPLOAD_MIN_BYTES must not be greater than UPLOAD_MAX_BYTES.");
  }

  return {
    webPort: parseInteger(process.env.WEB_PORT, 3000, "WEB_PORT", { min: 1, max: 65535 }),
    adminPassword: process.env.ADMIN_PASSWORD || "",
    sessionSecret: process.env.ADMIN_SESSION_SECRET || "",
    uploadDir: path.resolve(process.env.UPLOAD_DIR?.trim() || "/uploads"),
    mediaDir: path.resolve(process.env.WATCH_MEDIA_DIR?.trim() || "/movies"),
    minBytes,
    maxBytes,
    reserveBytes: parseInteger(process.env.UPLOAD_RESERVE_BYTES, 85 * 1024 ** 3, "UPLOAD_RESERVE_BYTES"),
    safetyMarginBytes: parseInteger(
      process.env.UPLOAD_SAFETY_MARGIN_BYTES,
      1 * 1024 ** 3,
      "UPLOAD_SAFETY_MARGIN_BYTES",
    ),
    deviceDailyLimit: parseInteger(process.env.UPLOAD_DEVICE_DAILY_LIMIT, 1, "UPLOAD_DEVICE_DAILY_LIMIT", { min: 1 }),
    ipDailyLimit: parseInteger(process.env.UPLOAD_IP_DAILY_LIMIT, 2, "UPLOAD_IP_DAILY_LIMIT", { min: 1 }),
    maxConcurrent: parseInteger(process.env.UPLOAD_MAX_CONCURRENT, 1, "UPLOAD_MAX_CONCURRENT", { min: 1 }),
    cookieSecure: parseBoolean(process.env.WEB_COOKIE_SECURE, false),
    trustProxy: parseBoolean(process.env.WEB_TRUST_PROXY, false),
  };
}

export function assertWebConfigReady(config) {
  if (!config.adminPassword) {
    throw new Error("ADMIN_PASSWORD is required to start the web server.");
  }

  if (!config.sessionSecret || config.sessionSecret.length < 16) {
    throw new Error("ADMIN_SESSION_SECRET is required and must be at least 16 characters long.");
  }
}
