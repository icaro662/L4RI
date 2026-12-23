import express from "express";
import path from "node:path";
import { UploadError } from "../services/uploadService.js";
import { deviceMiddleware } from "./device.js";

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function sendUploadError(req, res, err) {
  const known = err instanceof UploadError;
  const status = known ? err.status : 500;
  const code = known ? err.code : "INTERNAL_ERROR";
  const message = known ? err.message : "Upload failed due to an unexpected server error.";

  if (res.headersSent) {
    res.destroy();
    return;
  }

  if (known && err.retryAfterSec) {
    res.setHeader("Retry-After", String(err.retryAfterSec));
  }

  res.status(status).json({
    ok: false,
    code,
    message,
    retryAfterSec: known ? err.retryAfterSec || 0 : 0,
  });

  // Drain an unfinished request body so the browser can read the JSON error
  // response instead of hitting xhr.onerror from a mid-POST socket reset.
  if (!req.complete && !req.destroyed) {
    req.resume();
    const drainTimer = setTimeout(() => {
      if (!req.complete && !req.destroyed) {
        try {
          req.destroy();
        } catch {
          // Ignore socket teardown errors.
        }
      }
    }, 10_000);
    drainTimer.unref?.();
    const clearDrainTimer = () => clearTimeout(drainTimer);
    req.once("end", clearDrainTimer);
    req.once("close", clearDrainTimer);
  }
}

export function createUploadRouter({ config, store, uploadService, viewsDir }) {
  const router = express.Router();
  const ensureDevice = deviceMiddleware({ config, store });

  router.get("/upload", ensureDevice, (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(viewsDir, "upload.html"));
  });

  router.get("/api/upload/status", ensureDevice, asyncHandler(async (req, res) => {
    const rateLimit = store.getRateLimitStatus(req.deviceId, req.clientIp, Date.now(), config);
    let storage = null;

    try {
      storage = await uploadService.getStorageInfo();
    } catch {
      storage = null;
    }

    res.set("Cache-Control", "no-store").json({
      minBytes: config.minBytes,
      maxBytes: config.maxBytes,
      reserveBytes: config.reserveBytes,
      safetyMarginBytes: config.safetyMarginBytes,
      storage,
      rateLimit: {
        allowed: rateLimit.allowed,
        reason: rateLimit.reason,
        retryAfterSec: rateLimit.retryAfterSec,
      },
    });
  }));

  router.post("/api/upload", ensureDevice, async (req, res) => {
    try {
      const upload = await uploadService.receiveUpload(req, {
        deviceId: req.deviceId,
        ip: req.clientIp,
        userAgent: req.get("user-agent"),
      });

      res.status(201).json({
        ok: true,
        upload: {
          id: upload.id,
          originalName: upload.originalName,
          size: upload.size,
          status: upload.status,
          uploadedAt: upload.uploadedAt,
        },
      });
    } catch (err) {
      sendUploadError(req, res, err);
    }
  });

  return router;
}

export { asyncHandler, sendUploadError };
