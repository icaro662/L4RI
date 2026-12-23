/**
 * Streaming upload pipeline, disk-space guardrails, MP4 validation, and the
 * pending-movie approval queue.
 */
import fs from "node:fs/promises";
import { constants as fsConstants, createWriteStream } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Busboy from "busboy";
import { error as logError, log } from "../utils/logger.js";

const MAX_MULTIPART_OVERHEAD = 1024 * 1024;
const STORAGE_CHECK_INTERVAL_MS = 2000;
const ALLOWED_MIME_TYPES = new Set([
  "",
  "video/mp4",
  "application/mp4",
  "application/octet-stream",
  "binary/octet-stream",
]);
const VALIDATION_ERROR_CODES = new Set([
  "MISSING_FILE",
  "INVALID_FILE_TYPE",
  "INVALID_MIME_TYPE",
  "INVALID_MP4",
  "FILE_TOO_SMALL",
  "FILE_TOO_LARGE",
]);

export class UploadError extends Error {
  constructor(message, { status = 400, code = "UPLOAD_ERROR", retryAfterSec } = {}) {
    super(message);
    this.name = "UploadError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Math.max(0, value);
  let unit = 0;

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }

  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

export class UploadService {
  constructor(config, store) {
    this.config = config;
    this.store = store;
    this.pendingDir = path.join(config.uploadDir, "pending");
    this.tmpDir = path.join(config.uploadDir, "tmp");
    this.activeUploads = new Map();
  }

  async init() {
    await this.store.init();
    await fs.mkdir(this.config.mediaDir, { recursive: true });
    await fs.mkdir(this.pendingDir, { recursive: true });
    await fs.mkdir(this.tmpDir, { recursive: true });
  }

  async getFilesystemStats() {
    const stats = await fs.statfs(this.config.uploadDir);
    return {
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
      freeBytes: Number(stats.bavail) * Number(stats.bsize),
    };
  }

  async getFreeBytes() {
    const { freeBytes } = await this.getFilesystemStats();
    return freeBytes;
  }

  async getUploadDirUsedBytes() {
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err?.code === "ENOENT") return 0;
        throw err;
      }

      let total = 0;
      for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          total += await walk(entryPath);
        } else if (entry.isFile()) {
          try {
            const stats = await fs.stat(entryPath);
            total += stats.size;
          } catch (err) {
            if (err?.code !== "ENOENT") throw err;
          }
        }
      }
      return total;
    };

    return walk(this.config.uploadDir);
  }

  async getStorageInfo() {
    const [{ totalBytes, freeBytes }, uploadDirUsedBytes] = await Promise.all([
      this.getFilesystemStats(),
      this.getUploadDirUsedBytes(),
    ]);
    const uploadDirLimitBytes = this.config.reserveBytes;
    const safetyMarginBytes = this.config.safetyMarginBytes ?? 0;
    const capRemainingBytes = Math.max(0, uploadDirLimitBytes - uploadDirUsedBytes);
    const diskAvailableBytes = Math.max(0, freeBytes - safetyMarginBytes);

    return {
      totalBytes,
      freeBytes,
      uploadDirUsedBytes,
      uploadDirLimitBytes,
      safetyMarginBytes,
      capRemainingBytes,
      diskAvailableBytes,
      usableBytes: Math.min(capRemainingBytes, diskAvailableBytes),
      reserveBytes: uploadDirLimitBytes,
    };
  }

  async assertStorageForUpload(expectedBytes) {
    const expected = Math.max(0, Number(expectedBytes) || 0);
    const storage = await this.getStorageInfo();
    const exceedsCap = storage.uploadDirUsedBytes + expected > storage.uploadDirLimitBytes;
    const dipsIntoMargin = storage.freeBytes - expected < storage.safetyMarginBytes;

    if (exceedsCap || dipsIntoMargin) {
      throw new UploadError(
        `Not enough storage. The upload directory is capped at ${formatBytes(storage.uploadDirLimitBytes)} with ${formatBytes(storage.uploadDirUsedBytes)} used, and the host must keep ${formatBytes(storage.safetyMarginBytes)} free. Available now: ${formatBytes(storage.usableBytes)}.`,
        { status: 507, code: "INSUFFICIENT_STORAGE" },
      );
    }
  }

  async assertHostSafetyMarginForUpload(remainingBytes) {
    const expected = Math.max(0, Number(remainingBytes) || 0);
    const { freeBytes } = await this.getFilesystemStats();
    const safetyMarginBytes = this.config.safetyMarginBytes ?? 0;

    if (freeBytes - expected < safetyMarginBytes) {
      throw new UploadError(
        `Not enough storage. The host must keep ${formatBytes(safetyMarginBytes)} free, and only ${formatBytes(Math.max(0, freeBytes - safetyMarginBytes))} is usable for the rest of this upload.`,
        { status: 507, code: "INSUFFICIENT_STORAGE" },
      );
    }
  }

  validateContentLength(req) {
    const raw = req.headers["content-length"];
    const contentLength = Number(raw);

    if (!raw || !Number.isFinite(contentLength) || contentLength <= 0) {
      throw new UploadError("A Content-Length header is required for uploads.", {
        status: 411,
        code: "LENGTH_REQUIRED",
      });
    }

    if (contentLength < this.config.minBytes) {
      throw new UploadError(
        `File is too small. Minimum size is ${formatBytes(this.config.minBytes)}.`,
        { status: 413, code: "FILE_TOO_SMALL" },
      );
    }

    if (contentLength > this.config.maxBytes + MAX_MULTIPART_OVERHEAD) {
      throw new UploadError(
        `File is too large. Maximum size is ${formatBytes(this.config.maxBytes)}.`,
        { status: 413, code: "FILE_TOO_LARGE" },
      );
    }

    return contentLength;
  }

  async receiveUpload(req, { deviceId, ip, userAgent }) {
    const now = Date.now();
    const rateLimit = this.store.getRateLimitStatus(deviceId, ip, now, this.config);

    if (!rateLimit.allowed) {
      const minutes = Math.max(1, Math.ceil(rateLimit.retryAfterSec / 60));
      throw new UploadError(
        `Upload limit reached. Try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        { status: 429, code: "RATE_LIMITED", retryAfterSec: rateLimit.retryAfterSec },
      );
    }

    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("multipart/form-data")) {
      throw new UploadError("Expected a multipart/form-data upload.", {
        status: 415,
        code: "INVALID_CONTENT_TYPE",
      });
    }

    const contentLength = this.validateContentLength(req);

    if (this.activeUploads.size >= this.config.maxConcurrent) {
      throw new UploadError("Another upload is already in progress. Please try again shortly.", {
        status: 503,
        code: "UPLOAD_IN_PROGRESS",
        retryAfterSec: 30,
      });
    }

    const uploadId = `${Date.now()}-${randomBytes(8).toString("hex")}`;
    const tempPath = path.join(this.tmpDir, `${uploadId}.part`);
    const pendingName = `${uploadId}.mp4`;
    const pendingPath = path.join(this.pendingDir, pendingName);

    this.activeUploads.set(uploadId, {
      id: uploadId,
      deviceId,
      ip,
      originalName: null,
      bytes: 0,
      startedAt: now,
      req,
    });

    let movedToPending = false;

    try {
      await this.assertStorageForUpload(contentLength);

      const { originalName, size } = await this._streamMultipart(req, {
        uploadId,
        tempPath,
        contentLength,
      });

      if (size < this.config.minBytes) {
        throw new UploadError(
          `File is too small. Minimum size is ${formatBytes(this.config.minBytes)}.`,
          { status: 413, code: "FILE_TOO_SMALL" },
        );
      }
      if (size > this.config.maxBytes) {
        throw new UploadError(
          `File is too large. Maximum size is ${formatBytes(this.config.maxBytes)}.`,
          { status: 413, code: "FILE_TOO_LARGE" },
        );
      }

      await this.assertMp4Signature(tempPath);

      await this.assertStorageForUpload(0);

      await fs.rename(tempPath, pendingPath);
      movedToPending = true;

      const upload = {
        id: uploadId,
        originalName,
        storedName: pendingName,
        size,
        deviceId,
        ip,
        userAgent: String(userAgent || "").slice(0, 300),
        uploadedAt: new Date().toISOString(),
        status: "pending",
      };

      this.store.recordUploadSuccess({ deviceId, ip, upload, now: Date.now() });
      await this.store.save();

      log("Upload", `Queued "${originalName}" (${formatBytes(size)}) for admin validation.`);
      return upload;
    } catch (err) {
      if (movedToPending) {
        await fs.unlink(pendingPath).catch(() => {});
      }

      if (err instanceof UploadError && VALIDATION_ERROR_CODES.has(err.code)) {
        try {
          this.store.recordAttempt(deviceId, ip, Date.now());
          await this.store.save();
        } catch {
          // Validation errors should still reach the caller if persistence fails.
        }
      }

      throw err;
    } finally {
      this.activeUploads.delete(uploadId);
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  _streamMultipart(req, { uploadId, tempPath, contentLength }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let busboy;
      let writeStream = null;
      let fileReceived = false;
      let originalName = "";
      let byteCount = 0;
      let writeFinished = false;
      let busboyClosed = false;
      let storageTimer = null;

      const cleanupTimer = () => {
        if (storageTimer) {
          clearInterval(storageTimer);
          storageTimer = null;
        }
      };

      const fail = (err) => {
        if (settled) return;
        logError(
          "Upload",
          `Upload ${uploadId} failed (code=${err?.code ?? "UNKNOWN"}, status=${err?.status ?? "NA"}): ${err?.message || "unknown error"}`,
        );
        settled = true;
        aborted = true;
        cleanupTimer();

        if (writeStream && !writeStream.destroyed) {
          try {
            writeStream.destroy();
          } catch {
            // Ignore stream teardown errors.
          }
        }

        try {
          req.unpipe(busboy);
        } catch {
          // Ignore unpipe errors.
        }

        reject(err);
      };

      const maybeResolve = () => {
        if (settled || aborted) return;
        if (!fileReceived || !writeFinished || !busboyClosed) return;
        settled = true;
        cleanupTimer();
        resolve({ originalName, size: byteCount });
      };

      try {
        busboy = Busboy({
          headers: req.headers,
          limits: {
            files: 1,
            fileSize: this.config.maxBytes,
            fields: 5,
            parts: 8,
          },
          defParamCharset: "utf8",
        });
      } catch {
        reject(new UploadError("Invalid multipart upload.", { status: 400, code: "INVALID_MULTIPART" }));
        return;
      }

      req.on("aborted", () => fail(new UploadError("Upload was interrupted.", { status: 400, code: "UPLOAD_ABORTED" })));
      req.on("error", () => fail(new UploadError("Upload was interrupted.", { status: 400, code: "UPLOAD_ABORTED" })));
      req.on("close", () => {
        if (!req.complete) {
          fail(new UploadError("Upload was interrupted.", { status: 400, code: "UPLOAD_ABORTED" }));
        }
      });
      busboy.on("error", () => fail(new UploadError("Invalid multipart upload.", { status: 400, code: "INVALID_MULTIPART" })));

      busboy.on("filesLimit", () => fail(new UploadError("Only one file can be uploaded at a time.", {
        status: 400,
        code: "TOO_MANY_FILES",
      })));
      busboy.on("partsLimit", () => fail(new UploadError("Too many multipart fields.", {
        status: 400,
        code: "INVALID_MULTIPART",
      })));
      busboy.on("fieldsLimit", () => fail(new UploadError("Too many multipart fields.", {
        status: 400,
        code: "INVALID_MULTIPART",
      })));

      busboy.on("file", (fieldName, file, info) => {
        if (settled) {
          file.resume();
          return;
        }

        if (fieldName !== "file") {
          file.resume();
          fail(new UploadError('Expected the video in a field named "file".', {
            status: 400,
            code: "INVALID_FILE_FIELD",
          }));
          return;
        }

        if (fileReceived) {
          file.resume();
          fail(new UploadError("Only one file can be uploaded at a time.", {
            status: 400,
            code: "TOO_MANY_FILES",
          }));
          return;
        }

        fileReceived = true;

        try {
          originalName = this._sanitizeClientFilename(info.filename);
          this._validateMimeType(info.mimeType);
        } catch (err) {
          file.resume();
          fail(err);
          return;
        }

        const active = this.activeUploads.get(uploadId);
        if (active) active.originalName = originalName;

        writeStream = createWriteStream(tempPath, { flags: "wx" });
        writeStream.on("error", () => fail(new UploadError("Could not write the uploaded file.", {
          status: 500,
          code: "WRITE_FAILED",
        })));
        writeStream.on("finish", () => {
          writeFinished = true;
          maybeResolve();
        });

        file.on("limit", () => fail(new UploadError(
          `File is too large. Maximum size is ${formatBytes(this.config.maxBytes)}.`,
          { status: 413, code: "FILE_TOO_LARGE" },
        )));
        file.on("error", () => fail(new UploadError("Upload was interrupted.", {
          status: 400,
          code: "UPLOAD_ABORTED",
        })));
        file.on("data", (chunk) => {
          byteCount += chunk.length;
          const activeUpload = this.activeUploads.get(uploadId);
          if (activeUpload) activeUpload.bytes = byteCount;
        });

        file.pipe(writeStream);
      });

      busboy.on("close", () => {
        busboyClosed = true;
        if (!fileReceived) {
          fail(new UploadError("No file was provided.", { status: 400, code: "MISSING_FILE" }));
          return;
        }
        maybeResolve();
      });

      storageTimer = setInterval(async () => {
        if (settled || aborted) return;
        try {
          const remainingBytes = Math.max(0, contentLength - byteCount);
          await this.assertHostSafetyMarginForUpload(remainingBytes);
        } catch (err) {
          if (err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE" && !settled) {
            fail(err);
            return;
          }
          // Ignore transient statfs failures; the final check still applies.
        }
      }, STORAGE_CHECK_INTERVAL_MS);

      req.pipe(busboy);
    });
  }

  _sanitizeClientFilename(filename) {
    const normalized = String(filename || "").replaceAll("\\", "/");
    let base = path.posix.basename(normalized).replace(/[\u0000-\u001f\u007f]/g, "").trim();

    if (!base) {
      throw new UploadError("A video file is required.", { status: 400, code: "MISSING_FILE" });
    }

    if (!base.toLowerCase().endsWith(".mp4")) {
      throw new UploadError("Only .mp4 files are allowed.", { status: 415, code: "INVALID_FILE_TYPE" });
    }

    if (base.length > 200) {
      base = `${base.slice(0, 196)}${base.slice(-4)}`;
    }

    return base;
  }

  _validateMimeType(mimeType) {
    const normalized = String(mimeType || "").trim().toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(normalized)) {
      throw new UploadError("Only MP4 video files are allowed.", {
        status: 415,
        code: "INVALID_MIME_TYPE",
      });
    }
  }

  async assertMp4Signature(filePath) {
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(64);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead < 12 || buffer.subarray(4, 8).toString("ascii") !== "ftyp") {
        throw new UploadError("The uploaded file is not a valid MP4 video.", {
          status: 415,
          code: "INVALID_MP4",
        });
      }
    } finally {
      await handle.close();
    }
  }

  getPendingFilePath(upload) {
    const storedName = path.basename(String(upload?.storedName || ""));
    const fullPath = path.resolve(this.pendingDir, storedName);
    if (!storedName || path.dirname(fullPath) !== this.pendingDir) {
      throw new UploadError("Invalid pending upload path.", { status: 400, code: "INVALID_PATH" });
    }
    return fullPath;
  }

  async approveUpload(id) {
    const upload = this.store.getUpload(id);
    if (!upload) {
      throw new UploadError("Upload not found.", { status: 404, code: "NOT_FOUND" });
    }
    if (upload.status !== "pending") {
      throw new UploadError("This upload is no longer pending.", { status: 409, code: "NOT_PENDING" });
    }

    const source = this.getPendingFilePath(upload);
    try {
      const stats = await fs.stat(source);
      if (!stats.isFile()) throw new Error("not a file");
    } catch {
      throw new UploadError("The pending file is missing from disk.", { status: 404, code: "FILE_MISSING" });
    }

    await fs.mkdir(this.config.mediaDir, { recursive: true });
    const approvedName = await this._chooseAvailableMovieName(upload.originalName);
    const target = path.join(this.config.mediaDir, approvedName);

    try {
      await fs.rename(source, target);
    } catch (err) {
      if (err?.code !== "EXDEV") throw err;
      await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
      await fs.unlink(source);
    }

    this.store.updateUpload(id, {
      status: "approved",
      approvedName,
      reviewedAt: new Date().toISOString(),
    });
    await this.store.save();

    log("Upload", `Approved "${upload.originalName}" as "${approvedName}".`);
    return this.store.getUpload(id);
  }

  async rejectUpload(id) {
    const upload = this.store.getUpload(id);
    if (!upload) {
      throw new UploadError("Upload not found.", { status: 404, code: "NOT_FOUND" });
    }
    if (upload.status !== "pending") {
      throw new UploadError("This upload is no longer pending.", { status: 409, code: "NOT_PENDING" });
    }

    const source = this.getPendingFilePath(upload);
    await fs.unlink(source).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
    });

    this.store.updateUpload(id, {
      status: "rejected",
      reviewedAt: new Date().toISOString(),
    });
    await this.store.save();

    log("Upload", `Rejected "${upload.originalName}".`);
    return this.store.getUpload(id);
  }

  async _chooseAvailableMovieName(originalName) {
    const parsed = path.parse(path.basename(String(originalName || "movie.mp4")));
    const safeBase = parsed.name
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_")
      .replace(/^[.\s]+|[.\s]+$/g, "")
      .slice(0, 160) || "movie";

    for (let index = 0; index < 1000; index += 1) {
      const candidate = index === 0 ? `${safeBase}.mp4` : `${safeBase} (${index}).mp4`;
      const candidatePath = path.join(this.config.mediaDir, candidate);
      try {
        await fs.access(candidatePath);
      } catch (err) {
        if (err?.code === "ENOENT") return candidate;
        throw err;
      }
    }

    throw new UploadError("Could not choose an available movie filename.", {
      status: 500,
      code: "NAME_CONFLICT",
    });
  }

  async deleteMovie(movie) {
    const name = String(movie || "");
    if (
      !name ||
      name === "." ||
      name === ".." ||
      name !== path.basename(name) ||
      name.includes("/") ||
      name.includes("\\") ||
      !name.toLowerCase().endsWith(".mp4")
    ) {
      throw new UploadError("Invalid movie filename.", { status: 400, code: "INVALID_MOVIE" });
    }

    const fullPath = path.resolve(this.config.mediaDir, name);
    if (path.dirname(fullPath) !== this.config.mediaDir) {
      throw new UploadError("Invalid movie filename.", { status: 400, code: "INVALID_MOVIE" });
    }

    const stats = await fs.stat(fullPath).catch(() => null);
    if (!stats?.isFile()) {
      throw new UploadError("Movie not found.", { status: 404, code: "MOVIE_NOT_FOUND" });
    }

    await fs.unlink(fullPath);
    log("Upload", `Deleted movie "${name}".`);
    return name;
  }

  async listMoviesWithDetails(activeMovie = null) {
    let entries;
    try {
      entries = await fs.readdir(this.config.mediaDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
      throw err;
    }

    const names = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".mp4"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    return Promise.all(names.map(async (name) => {
      const stats = await fs.stat(path.join(this.config.mediaDir, name)).catch(() => null);
      return {
        name,
        size: stats?.size || 0,
        modifiedAt: stats?.mtime ? stats.mtime.toISOString() : null,
        active: name === activeMovie,
      };
    }));
  }

  getActiveUploads() {
    return Array.from(this.activeUploads.values()).map((upload) => ({
      id: upload.id,
      deviceId: upload.deviceId,
      originalName: upload.originalName,
      bytes: upload.bytes,
      startedAt: upload.startedAt,
    }));
  }

  abortAllUploads() {
    for (const upload of this.activeUploads.values()) {
      try {
        upload.req?.destroy();
      } catch (err) {
        logError("Upload", `Failed to abort active upload ${upload.id}: ${err?.message || "unknown error"}`);
      }
    }
  }

  async waitForActiveUploads(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (this.activeUploads.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
