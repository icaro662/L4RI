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
const DEFAULT_MAX_FILES = 3;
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

    const maxFiles = this.config.maxFiles ?? DEFAULT_MAX_FILES;
    const maxRequestBytes = maxFiles * this.config.maxBytes + MAX_MULTIPART_OVERHEAD;
    if (contentLength > maxRequestBytes) {
      throw new UploadError(
        `The upload batch is too large. Each file may be at most ${formatBytes(this.config.maxBytes)}, with up to ${maxFiles} files per upload.`,
        { status: 413, code: "FILE_TOO_LARGE" },
      );
    }

    return contentLength;
  }

  _assertFileSize(size, originalName) {
    if (size < this.config.minBytes) {
      throw new UploadError(
        `${originalName}: File is too small. Minimum size is ${formatBytes(this.config.minBytes)}.`,
        { status: 413, code: "FILE_TOO_SMALL" },
      );
    }
    if (size > this.config.maxBytes) {
      throw new UploadError(
        `${originalName}: File is too large. Maximum size is ${formatBytes(this.config.maxBytes)}.`,
        { status: 413, code: "FILE_TOO_LARGE" },
      );
    }
  }

  async receiveUpload(req, { ipKey }) {
    const now = Date.now();
    const rateLimit = this.store.getRateLimitStatus(ipKey, now, this.config);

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

    const batchId = `${Date.now()}-${randomBytes(8).toString("hex")}`;
    const batch = {
      id: batchId,
      startedAt: now,
      req,
      files: [],
    };
    this.activeUploads.set(batchId, batch);

    const movedToPending = [];
    let tempFiles = [];
    let pendingFiles = [];

    try {
      const payloadUpperBound = Math.max(0, contentLength - MAX_MULTIPART_OVERHEAD);
      await this.assertStorageForUpload(payloadUpperBound);

      const received = await this._streamMultipart(req, { batch, contentLength });
      tempFiles = received;
      if (received.length === 0) {
        throw new UploadError("No file was provided.", { status: 400, code: "MISSING_FILE" });
      }
      const maxFiles = this.config.maxFiles ?? DEFAULT_MAX_FILES;
      if (received.length > maxFiles) {
        throw new UploadError(`At most ${maxFiles} files can be uploaded at once.`, {
          status: 400,
          code: "TOO_MANY_FILES",
        });
      }

      for (const entry of received) {
        this._assertFileSize(entry.size, entry.originalName);
        try {
          await this.assertMp4Signature(entry.tempPath);
        } catch (err) {
          if (err instanceof UploadError) err.message = `${entry.originalName}: ${err.message}`;
          throw err;
        }
      }

      await this.assertStorageForUpload(0);

      for (const entry of received) {
        await fs.rename(entry.tempPath, entry.pendingPath);
        movedToPending.push({ ...entry, moved: true });
      }

      pendingFiles = received.map((entry) => ({
        id: entry.id,
        originalName: entry.originalName,
        storedName: entry.pendingName,
        size: entry.size,
        uploadedAt: new Date().toISOString(),
        status: "pending",
      }));

      this.store.recordUploadSuccess({ ipKey, uploads: pendingFiles, now: Date.now() });
      await this.store.save();

      for (const upload of pendingFiles) {
        log("Upload", `Queued "${upload.originalName}" (${formatBytes(upload.size)}) for admin validation.`);
      }
      return pendingFiles;
    } catch (err) {
      for (const entry of movedToPending) {
        await fs.unlink(entry.pendingPath).catch(() => {});
      }
      for (const entry of tempFiles) {
        await fs.unlink(entry.tempPath).catch(() => {});
      }
      throw err;
    } finally {
      this.activeUploads.delete(batchId);
    }
  }

  _streamMultipart(req, { batch, contentLength }) {
    const maxFiles = this.config.maxFiles ?? DEFAULT_MAX_FILES;
    return new Promise((resolve, reject) => {
      let settled = false;
      let aborted = false;
      let busboy;
      const files = [];
      const filePromises = [];
      const writeStreams = [];
      let busboyClosed = false;
      let storageTimer = null;

      const cleanupTimer = () => {
        if (storageTimer) {
          clearInterval(storageTimer);
          storageTimer = null;
        }
      };

      const cleanupTempFiles = () => Promise.allSettled(files.map((entry) => fs.unlink(entry.tempPath)));

      const fail = (err) => {
        if (settled) return;
        settled = true;
        aborted = true;
        cleanupTimer();
        logError(
          "Upload",
          `Upload batch ${batch.id} failed (code=${err?.code ?? "UNKNOWN"}, status=${err?.status ?? "NA"}): ${err?.message || "unknown error"}`,
        );

        for (const stream of writeStreams) {
          if (stream && !stream.destroyed) {
            try {
              stream.destroy();
            } catch {
              // Ignore stream teardown errors.
            }
          }
        }

        try {
          req.unpipe(busboy);
        } catch {
          // Ignore unpipe errors.
        }

        cleanupTempFiles().finally(() => reject(err));
      };

      try {
        busboy = Busboy({
          headers: req.headers,
          limits: {
            files: maxFiles,
            fileSize: this.config.maxBytes,
            fields: 5,
            parts: maxFiles + 5,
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

      busboy.on("filesLimit", () => fail(new UploadError(`At most ${maxFiles} files can be uploaded at once.`, {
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

        if (fieldName !== "file" && fieldName !== "files") {
          file.resume();
          fail(new UploadError('Expected videos in fields named "files".', {
            status: 400,
            code: "INVALID_FILE_FIELD",
          }));
          return;
        }

        let originalName;
        try {
          originalName = this._sanitizeClientFilename(info.filename);
          this._validateMimeType(info.mimeType);
        } catch (err) {
          file.resume();
          fail(err);
          return;
        }

        if (files.length >= maxFiles) {
          file.resume();
          fail(new UploadError(`At most ${maxFiles} files can be uploaded at once.`, {
            status: 400,
            code: "TOO_MANY_FILES",
          }));
          return;
        }

        const id = `${Date.now()}-${randomBytes(8).toString("hex")}`;
        const tempPath = path.join(this.tmpDir, `${id}.part`);
        const pendingName = `${id}.mp4`;
        const entry = {
          id,
          originalName,
          size: 0,
          tempPath,
          pendingName,
          pendingPath: path.join(this.pendingDir, pendingName),
        };
        files.push(entry);
        batch.files.push({
          id,
          originalName,
          bytes: 0,
          startedAt: Date.now(),
        });

        const writeStream = createWriteStream(tempPath, { flags: "wx" });
        writeStreams.push(writeStream);
        const writeDone = new Promise((resolveWrite, rejectWrite) => {
          writeStream.on("error", () => {
            const err = new UploadError(`${originalName}: Could not write the uploaded file.`, {
              status: 500,
              code: "WRITE_FAILED",
            });
            rejectWrite(err);
            fail(err);
          });
          writeStream.on("finish", resolveWrite);
        });
        filePromises.push(writeDone);

        file.on("limit", () => fail(new UploadError(
          `${originalName}: File is too large. Maximum size is ${formatBytes(this.config.maxBytes)}.`,
          { status: 413, code: "FILE_TOO_LARGE" },
        )));
        file.on("error", () => fail(new UploadError("Upload was interrupted.", {
          status: 400,
          code: "UPLOAD_ABORTED",
        })));
        file.on("data", (chunk) => {
          entry.size += chunk.length;
          const active = batch.files.find((item) => item.id === id);
          if (active) active.bytes = entry.size;
        });

        file.pipe(writeStream);
      });

      busboy.on("close", async () => {
        busboyClosed = true;
        if (settled) return;
        if (files.length === 0) {
          fail(new UploadError("No file was provided.", { status: 400, code: "MISSING_FILE" }));
          return;
        }
        try {
          const pending = filePromises.map((promise) => promise.catch((err) => { throw err; }));
          await Promise.all(pending);
          if (settled || aborted) return;
          settled = true;
          cleanupTimer();
          resolve(files);
        } catch (err) {
          fail(err);
        }
      });

      storageTimer = setInterval(async () => {
        if (settled || aborted) return;
        try {
          const receivedBytes = files.reduce((total, entry) => total + entry.size, 0);
          const remainingBytes = Math.max(0, contentLength - receivedBytes);
          await this.assertHostSafetyMarginForUpload(remainingBytes);
        } catch (err) {
          if (err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE" && !settled) {
            fail(err);
          }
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

  _validateMovieFilename(movie, { allowMissing = false } = {}) {
    const name = String(movie || "").trim();
    if (
      (!name && !allowMissing) ||
      name === "." ||
      name === ".." ||
      name.length > 200 ||
      name !== path.basename(name) ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      /[\u0000-\u001f\u007f]/.test(name) ||
      !name.toLowerCase().endsWith(".mp4")
    ) {
      throw new UploadError("Invalid movie filename.", { status: 400, code: "INVALID_MOVIE" });
    }
    return name;
  }

  async _assertMovieExists(name) {
    const fullPath = path.resolve(this.config.mediaDir, name);
    if (path.dirname(fullPath) !== this.config.mediaDir) {
      throw new UploadError("Invalid movie filename.", { status: 400, code: "INVALID_MOVIE" });
    }
    const stats = await fs.stat(fullPath).catch(() => null);
    if (!stats?.isFile()) {
      throw new UploadError("Movie not found.", { status: 404, code: "MOVIE_NOT_FOUND" });
    }
    return fullPath;
  }

  async deleteMovie(movie) {
    const name = this._validateMovieFilename(movie);
    const fullPath = await this._assertMovieExists(name);
    await fs.unlink(fullPath);
    log("Upload", `Deleted movie "${name}".`);
    return name;
  }

  async renameMovie(movie, newName) {
    const oldName = this._validateMovieFilename(movie);
    const targetName = this._validateMovieFilename(newName);
    const oldPath = await this._assertMovieExists(oldName);
    if (oldName === targetName) {
      return { oldName, newName: targetName };
    }

    const targetPath = path.resolve(this.config.mediaDir, targetName);
    if (path.dirname(targetPath) !== this.config.mediaDir) {
      throw new UploadError("Invalid movie filename.", { status: 400, code: "INVALID_MOVIE" });
    }
    try {
      await fs.access(targetPath);
      throw new UploadError("A movie with that filename already exists.", {
        status: 409,
        code: "MOVIE_EXISTS",
      });
    } catch (err) {
      if (err instanceof UploadError) throw err;
      if (err?.code !== "ENOENT") throw err;
    }

    await fs.rename(oldPath, targetPath);
    log("Upload", `Renamed movie "${oldName}" to "${targetName}".`);
    return { oldName, newName: targetName };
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
    const active = [];
    for (const batch of this.activeUploads.values()) {
      for (const file of batch.files || []) {
        active.push({
          id: file.id,
          originalName: file.originalName,
          bytes: file.bytes,
          startedAt: file.startedAt || batch.startedAt,
        });
      }
    }
    return active.sort((a, b) => a.startedAt - b.startedAt);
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
