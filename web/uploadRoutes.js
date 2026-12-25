import express from "express";
import path from "node:path";
import { UploadError } from "../services/uploadService.js";
import { getClientIp } from "./httpUtils.js";
import { deriveIpKey } from "./privacy.js";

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

  router.use((req, res, next) => {
    // The raw address exists only for this request. All persistence and admin
    // operations use the keyed anonymous bucket derived below.
    req.ipKey = deriveIpKey(getClientIp(req), config.sessionSecret, "upload-rate-limit");
    next();
  });

  router.get("/upload", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(viewsDir, "upload.html"));
  });

  router.get("/api/upload/status", asyncHandler(async (req, res) => {
    const rateLimit = store.getRateLimitStatus(req.ipKey, Date.now(), config);
    let storage = null;

    try {
      storage = await uploadService.getStorageInfo();
    } catch {
      storage = null;
    }

    res.set("Cache-Control", "no-store").json({
      minBytes: config.minBytes,
      maxBytes: config.maxBytes,
      maxFiles: config.maxFiles || 3,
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

  router.post("/api/upload", async (req, res) => {
    try {
      const uploads = await uploadService.receiveUpload(req, {
        ipKey: req.ipKey,
      });

      res.status(201).json({
        ok: true,
        uploads: uploads.map((upload) => ({
          id: upload.id,
          originalName: upload.originalName,
          size: upload.size,
          status: upload.status,
          uploadedAt: upload.uploadedAt,
        })),
      });
    } catch (err) {
      sendUploadError(req, res, err);
    }
  });

  return router;
}

export { asyncHandler, sendUploadError };
