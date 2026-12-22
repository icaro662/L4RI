import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  parseCookies,
  serializeCookie,
  timingSafeStringEqual,
} from "./httpUtils.js";

const SESSION_COOKIE = "l4ri_admin";
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

function digestPassword(password) {
  return createHash("sha256").update(String(password), "utf8").digest();
}

export class AdminAuth {
  constructor(config) {
    this.config = config;
    this.loginFailures = new Map();
  }

  passwordMatches(password) {
    if (typeof password !== "string" || password.length === 0) return false;

    const expected = digestPassword(this.config.adminPassword);
    const actual = digestPassword(password);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  getLoginBlock(ip, now = Date.now()) {
    const failures = this.loginFailures.get(ip);
    if (!failures) return null;

    const recent = failures.filter((timestamp) => now - timestamp < LOGIN_WINDOW_MS);
    if (recent.length === 0) {
      this.loginFailures.delete(ip);
      return null;
    }

    this.loginFailures.set(ip, recent);

    if (recent.length < LOGIN_MAX_FAILURES) return null;

    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + LOGIN_WINDOW_MS - now) / 1000));
    return { retryAfterSec };
  }

  recordLoginFailure(ip, now = Date.now()) {
    const failures = (this.loginFailures.get(ip) || []).filter((timestamp) => now - timestamp < LOGIN_WINDOW_MS);
    failures.push(now);
    this.loginFailures.set(ip, failures);
  }

  clearLoginFailures(ip) {
    this.loginFailures.delete(ip);
  }

  createSession(now = Date.now()) {
    const issuedAt = Math.floor(now / 1000);
    const expiresAt = issuedAt + SESSION_TTL_SECONDS;
    const csrfToken = randomBytes(24).toString("hex");
    const payload = {
      sub: "admin",
      iat: issuedAt,
      exp: expiresAt,
      csrf: csrfToken,
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signature = createHmacSignature(encoded, this.config.sessionSecret);
    const cookieValue = `${encoded}.${signature}`;
    const cookie = serializeCookie(SESSION_COOKIE, cookieValue, {
      maxAge: SESSION_TTL_SECONDS,
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      secure: this.config.cookieSecure,
    });

    return { cookie, session: payload, csrfToken };
  }

  getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE];
    if (!raw) return null;

    const separator = raw.lastIndexOf(".");
    if (separator <= 0) return null;

    const encoded = raw.slice(0, separator);
    const signature = raw.slice(separator + 1);
    const expected = createHmacSignature(encoded, this.config.sessionSecret);
    if (!timingSafeStringEqual(signature, expected)) return null;

    try {
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (payload?.sub !== "admin" || typeof payload.exp !== "number") return null;
      if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
      if (typeof payload.csrf !== "string") return null;
      return payload;
    } catch {
      return null;
    }
  }

  clearSessionCookie() {
    return serializeCookie(SESSION_COOKIE, "", {
      maxAge: 0,
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      secure: this.config.cookieSecure,
    });
  }

  verifyCsrf(expected, provided) {
    return timingSafeStringEqual(expected, provided);
  }
}

function createHmacSignature(value, secret) {
  return createHmac("sha256", secret)
    .update(`${secret}:${value}`)
    .digest("base64url");
}
