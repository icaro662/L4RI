import { randomBytes } from "node:crypto";
import {
  getClientIp,
  parseCookies,
  serializeCookie,
  signValue,
  verifySignedValue,
} from "./httpUtils.js";

const DEVICE_COOKIE = "wp_device";
const DEVICE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const DEVICE_ID_PATTERN = /^[0-9a-f]{32}$/;

export function getDeviceId(req, config) {
  const cookies = parseCookies(req.headers.cookie);
  const verified = verifySignedValue(cookies[DEVICE_COOKIE], config.sessionSecret);
  return verified && DEVICE_ID_PATTERN.test(verified) ? verified : null;
}

export function deviceMiddleware({ config, store }) {
  return async (req, res, next) => {
    try {
      let deviceId = getDeviceId(req, config);
      const shouldSetCookie = !deviceId;

      if (!deviceId) {
        deviceId = randomBytes(16).toString("hex");
      }

      const ip = getClientIp(req);
      req.deviceId = deviceId;
      req.clientIp = ip;

      if (shouldSetCookie) {
        const signed = signValue(deviceId, config.sessionSecret);
        res.append(
          "Set-Cookie",
          serializeCookie(DEVICE_COOKIE, signed, {
            maxAge: DEVICE_COOKIE_MAX_AGE,
            httpOnly: true,
            sameSite: "Lax",
            path: "/",
            secure: config.cookieSecure,
          }),
        );
      }

      await store.ensureDevice(deviceId, ip, Date.now());
      next();
    } catch (err) {
      next(err);
    }
  };
}
