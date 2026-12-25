import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { error as logError } from "../utils/logger.js";
import { getClientIp, escapeHtml } from "./httpUtils.js";
import { deriveIpKey } from "./privacy.js";
import { asyncHandler } from "./uploadRoutes.js";
import {
  getActiveAdminUrl,
  getActiveSession,
  getStatus,
  replaceRoom,
  stopRoom,
} from "../services/watchPartyService.js";

async function sendRestartResult(res, options) {
  let result;
  try {
    result = await replaceRoom(options);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not restart watch party.";
    if (/not found|not configured|Invalid|required|did not become ready|exited before|Failed to start/i.test(message)) {
      return res.status(409).json({ ok: false, error: message });
    }
    logError("Web", `Failed to restart watch party: ${message}`);
    return res.status(500).json({ ok: false, error: "Could not restart watch party." });
  }

  if (!result.started) {
    return res.status(409).json({ ok: false, error: "The watch party could not be restarted.", result });
  }

  return res.json({ ok: true, result });
}

function requireAdminPage(auth) {
  return (req, res, next) => {
    const session = auth.getSession(req);
    if (!session) return res.redirect(303, "/admin/login");
    req.adminSession = session;
    res.set("Cache-Control", "no-store");
    next();
  };
}

function requireAdminApi(auth) {
  return (req, res, next) => {
    const session = auth.getSession(req);
    if (!session) {
      return res.status(401).json({ ok: false, error: "Authentication required." });
    }
    req.adminSession = session;
    res.set("Cache-Control", "no-store");
    next();
  };
}

function requireCsrf(auth) {
  return (req, res, next) => {
    const provided = req.get("x-csrf-token") || req.body?._csrf;
    if (!auth.verifyCsrf(req.adminSession?.csrf, provided)) {
      return res.status(403).json({ ok: false, error: "Invalid CSRF token." });
    }
    next();
  };
}

function serializeUpload(upload) {
  return {
    id: upload.id,
    originalName: upload.originalName,
    size: upload.size,
    status: upload.status,
    uploadedAt: upload.uploadedAt,
    approvedName: upload.approvedName,
    reviewedAt: upload.reviewedAt,
  };
}

function serializeRateLimit(entry) {
  return {
    id: entry.id,
    label: `Anonymous IP #${String(entry.id).slice(0, 8)}`,
    uploads: entry.uploads,
    uploadLimit: entry.uploadLimit,
    bypass: entry.bypass,
    limited: entry.limited,
    retryAfterSec: entry.retryAfterSec,
  };
}

async function renderLoginPage(res, viewsDir, { status = 200, error = "" } = {}) {
  const template = await fs.readFile(path.join(viewsDir, "admin-login.html"), "utf8");
  res.set("Cache-Control", "no-store");
  res.status(status).send(template.replace("{{ERROR}}", escapeHtml(error)));
}

export function createAdminRouter({ config, auth, store, uploadService, viewsDir }) {
  const router = express.Router();
  const pageAuth = requireAdminPage(auth);
  const apiAuth = requireAdminApi(auth);
  const csrf = requireCsrf(auth);

  router.get("/admin/login", asyncHandler(async (req, res) => {
    if (auth.getSession(req)) return res.redirect(303, "/admin");
    return renderLoginPage(res, viewsDir);
  }));

  router.post("/admin/login", asyncHandler(async (req, res) => {
    const ipKey = deriveIpKey(getClientIp(req), config.sessionSecret, "admin-login");
    const now = Date.now();
    const block = auth.getLoginBlock(ipKey, now);

    if (block) {
      res.setHeader("Retry-After", String(block.retryAfterSec));
      return renderLoginPage(res, viewsDir, {
        status: 429,
        error: `Too many login attempts. Try again in ${Math.ceil(block.retryAfterSec / 60)} minute(s).`,
      });
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!auth.passwordMatches(password)) {
      auth.recordLoginFailure(ipKey, now);
      return renderLoginPage(res, viewsDir, { status: 401, error: "Incorrect password." });
    }

    auth.clearLoginFailures(ipKey);
    const session = auth.createSession(now);
    res.set("Set-Cookie", session.cookie);
    return res.redirect(303, "/admin");
  }));

  router.get("/admin", pageAuth, (req, res) => {
    res.sendFile(path.join(viewsDir, "admin.html"));
  });

  router.post("/admin/logout", apiAuth, csrf, (req, res) => {
    res.set("Set-Cookie", auth.clearSessionCookie());
    res.json({ ok: true });
  });

  router.get("/admin/api/state", apiAuth, asyncHandler(async (req, res) => {
    const active = getActiveSession();
    const status = await getStatus();
    const movies = await uploadService.listMoviesWithDetails(active?.movie || null);
    const queue = store.listUploads().map(serializeUpload);
    const rateLimits = store.listRateLimited(config).map((entry) => serializeRateLimit(entry, config));
    let storage = null;

    try {
      storage = await uploadService.getStorageInfo();
    } catch {
      storage = null;
    }

    res.json({
      ok: true,
      csrfToken: req.adminSession.csrf,
      limits: {
        minBytes: config.minBytes,
        maxBytes: config.maxBytes,
        reserveBytes: config.reserveBytes,
        safetyMarginBytes: config.safetyMarginBytes,
        ipDailyLimit: config.ipDailyLimit,
      },
      status: status.running
        ? { ...status, adminUrl: getActiveAdminUrl() }
        : status,
      movies,
      queue,
      rateLimits,
      storage,
      activeUploads: uploadService.getActiveUploads(),
    });
  }));

  router.post("/admin/api/party/stop", apiAuth, csrf, asyncHandler(async (req, res) => {
    const result = await stopRoom();
    res.json({ ok: true, result });
  }));

  router.post("/admin/api/party/change-admin", apiAuth, csrf, asyncHandler(async (req, res) => {
    const adminId = String(req.body?.adminId || "").trim();
    if (!/^\d{5,32}$/.test(adminId)) {
      return res.status(400).json({ ok: false, error: "Enter a valid numeric Fluxer user ID." });
    }

    const active = getActiveSession();
    if (!active) {
      return res.status(409).json({ ok: false, error: "No watch party is currently running." });
    }

    return sendRestartResult(res, { movie: active.movie, adminId });
  }));

  router.post("/admin/api/party/change-movie", apiAuth, csrf, asyncHandler(async (req, res) => {
    const movie = String(req.body?.movie || "").trim();
    if (!movie) {
      return res.status(400).json({ ok: false, error: "Choose a movie first." });
    }

    const active = getActiveSession();
    if (!active) {
      return res.status(409).json({ ok: false, error: "No watch party is currently running." });
    }

    return sendRestartResult(res, { movie, adminId: active.adminId });
  }));

  router.post("/admin/api/movies/delete", apiAuth, csrf, asyncHandler(async (req, res) => {
    const movie = String(req.body?.movie || "").trim();
    const active = getActiveSession();

    if (active?.movie === movie) {
      return res.status(409).json({
        ok: false,
        error: "This movie is currently playing. Stop or change the watch party before deleting it.",
      });
    }

    const deleted = await uploadService.deleteMovie(movie);
    res.json({ ok: true, deleted });
  }));

  router.post("/admin/api/movies/rename", apiAuth, csrf, asyncHandler(async (req, res) => {
    const movie = String(req.body?.movie || "").trim();
    const newName = String(req.body?.newName || "").trim();
    const active = getActiveSession();

    if (active?.movie === movie) {
      return res.status(409).json({
        ok: false,
        error: "This movie is currently playing. Stop or change the watch party before renaming it.",
      });
    }

    const renamed = await uploadService.renameMovie(movie, newName);
    res.json({ ok: true, ...renamed });
  }));

  router.get("/admin/api/uploads/:id/download", apiAuth, asyncHandler(async (req, res, next) => {
    const upload = store.getUpload(String(req.params.id || ""));
    if (!upload || upload.status !== "pending") {
      return res.status(404).json({ ok: false, error: "Pending upload not found." });
    }

    const filePath = uploadService.getPendingFilePath(upload);
    res.download(filePath, upload.originalName, (err) => {
      if (!err) return;
      if (!res.headersSent) {
        return res.status(404).json({ ok: false, error: "Pending file is missing from disk." });
      }
      next(err);
    });
  }));

  router.post("/admin/api/uploads/:id/approve", apiAuth, csrf, asyncHandler(async (req, res) => {
    const upload = await uploadService.approveUpload(String(req.params.id || ""));
    res.json({ ok: true, upload });
  }));

  router.post("/admin/api/uploads/:id/reject", apiAuth, csrf, asyncHandler(async (req, res) => {
    const upload = await uploadService.rejectUpload(String(req.params.id || ""));
    res.json({ ok: true, upload });
  }));

  router.post("/admin/api/rate-limits/:id", apiAuth, csrf, asyncHandler(async (req, res) => {
    const id = String(req.params.id || "");
    const action = String(req.body?.action || "");

    if (!["reset", "unlimit", "restore"].includes(action)) {
      return res.status(400).json({ ok: false, error: "Invalid rate-limit action." });
    }

    const target = store.updateRateLimit(id, action, Date.now());
    if (!target) {
      return res.status(404).json({ ok: false, error: "Rate-limit entry not found." });
    }

    await store.save();
    res.json({
      ok: true,
      rateLimits: store.listRateLimited(config).map((entry) => serializeRateLimit(entry)),
    });
  }));

  return router;
}
