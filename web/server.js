import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getWebConfig, assertWebConfigReady } from "./config.js";
import { AdminAuth } from "./adminAuth.js";
import { UploadStore } from "../services/uploadStore.js";
import { UploadError, UploadService } from "../services/uploadService.js";
import { createUploadRouter } from "./uploadRoutes.js";
import { createAdminRouter } from "./adminRoutes.js";
import { error as logError, log } from "../utils/logger.js";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const viewsDir = path.join(webDir, "views");
const publicDir = path.join(webDir, "public");

let httpServer = null;
let activeUploadService = null;

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " +
      "img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'",
  );
  next();
}

export function createWebApp({ config, store, uploadService, auth }) {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy ? 1 : false);
  app.use(securityHeaders);
  app.use(express.urlencoded({ extended: false, limit: "16kb" }));
  app.use(express.json({ limit: "64kb" }));
  app.use("/static", express.static(publicDir, {
    index: false,
    maxAge: 0,
    etag: true,
    lastModified: true,
    setHeaders(res) {
      res.setHeader("Cache-Control", "no-cache");
    },
  }));

  app.get("/healthz", (req, res) => {
    res.json({ ok: true });
  });

  app.get("/", (req, res) => {
    res.redirect(302, "/upload");
  });

  app.use(createUploadRouter({ config, store, uploadService, viewsDir }));
  app.use(createAdminRouter({ config, auth, store, uploadService, viewsDir }));

  app.use((req, res) => {
    const wantsJson = req.originalUrl.startsWith("/api/") || req.originalUrl.startsWith("/admin/api/");
    if (wantsJson) {
      return res.status(404).json({ ok: false, error: "Not found." });
    }
    return res.status(404).type("text").send("Not found.");
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    const known = err instanceof UploadError;
    const status = known ? err.status : 500;
    const wantsJson = req.originalUrl.startsWith("/api/") || req.originalUrl.startsWith("/admin/api/");

    if (status >= 500) {
      logError("Web", `${req.method} ${req.originalUrl} failed:`, err);
    }

    if (wantsJson) {
      return res.status(status).json({
        ok: false,
        code: known ? err.code : "INTERNAL_ERROR",
        error: known ? err.message : "Internal server error.",
      });
    }

    return res.status(status).type("text").send(known ? err.message : "Internal server error.");
  });

  return app;
}

export async function startWebServer() {
  if (httpServer) return httpServer;

  const config = getWebConfig();
  assertWebConfigReady(config);

  const store = new UploadStore(config);
  const uploadService = new UploadService(config, store);
  await uploadService.init();

  const auth = new AdminAuth(config);
  const app = createWebApp({ config, store, uploadService, auth });

  const server = await new Promise((resolve, reject) => {
    const candidate = app.listen(config.webPort, "0.0.0.0");
    // Large uploads can legitimately take longer than Node's default 5-minute request timeout.
    candidate.requestTimeout = 0;
    candidate.headersTimeout = 60_000;
    candidate.once("listening", () => resolve(candidate));
    candidate.once("error", reject);
  });

  httpServer = server;
  activeUploadService = uploadService;

  log("Web", `Upload page available at http://0.0.0.0:${config.webPort}/upload`);
  log("Web", `Admin panel available at http://0.0.0.0:${config.webPort}/admin`);
  return server;
}

export async function stopWebServer() {
  const server = httpServer;
  const uploadService = activeUploadService;
  httpServer = null;
  activeUploadService = null;

  if (!server) return;

  uploadService?.abortAllUploads();
  if (uploadService) {
    await uploadService.waitForActiveUploads(2000).catch(() => {});
  }

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const timer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, 3000);
    timer.unref?.();

    server.close(() => {
      clearTimeout(timer);
      finish();
    });
  });
}
