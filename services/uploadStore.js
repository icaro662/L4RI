/**
 * Persistent JSON-backed store for anonymous IP rate-limit buckets and the
 * movie validation queue. Writes are atomic and serialized.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { warn } from "../utils/logger.js";
import { createOpaqueId, deriveIpKey } from "../web/privacy.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const COMPLETED_HISTORY_LIMIT = 500;
const STATE_VERSION = 2;

function emptyState() {
  return {
    version: STATE_VERSION,
    ipBuckets: {},
    uploads: {},
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pruneTimestamps(timestamps, now, windowMs) {
  return timestamps.filter((timestamp) => Number.isFinite(timestamp) && timestamp > now - windowMs);
}

function retryAfterForLimit(timestamps, limit, now, windowMs) {
  const sorted = timestamps
    .filter((timestamp) => Number.isFinite(timestamp))
    .sort((a, b) => a - b);
  const needed = sorted.length - limit + 1;
  if (needed <= 0) return 0;
  const expiry = sorted[needed - 1] + windowMs;
  return Math.max(1, Math.ceil((expiry - now) / 1000));
}

function normalizeUploadRecord(id, upload) {
  if (!isPlainObject(upload)) return null;
  const normalized = {
    id: typeof upload.id === "string" && upload.id ? upload.id : id,
    originalName: typeof upload.originalName === "string" ? upload.originalName : "",
    storedName: typeof upload.storedName === "string" ? upload.storedName : "",
    size: Number.isFinite(Number(upload.size)) ? Number(upload.size) : 0,
    uploadedAt: typeof upload.uploadedAt === "string" ? upload.uploadedAt : new Date().toISOString(),
    status: typeof upload.status === "string" ? upload.status : "pending",
  };
  if (typeof upload.approvedName === "string" && upload.approvedName) {
    normalized.approvedName = upload.approvedName;
  }
  if (typeof upload.reviewedAt === "string" && upload.reviewedAt) {
    normalized.reviewedAt = upload.reviewedAt;
  }
  return normalized;
}

function normalizeState(parsed, secret) {
  const state = emptyState();
  if (!isPlainObject(parsed)) return state;

  if (isPlainObject(parsed.ipBuckets)) {
    for (const [storedKey, bucket] of Object.entries(parsed.ipBuckets)) {
      if (!isPlainObject(bucket)) continue;

      // Version 1 keyed buckets directly by raw IP and stored the address in `ip`.
      // Version 2 keys them by a keyed HMAC and exposes only a random public id.
      const key = parsed.version === STATE_VERSION
        && !bucket.ip
        && /^[0-9a-f]{64}$/.test(storedKey)
        ? storedKey
        : deriveIpKey(storedKey, secret, "upload-rate-limit");
      const timestamps = Array.isArray(bucket.uploadTimestamps)
        ? bucket.uploadTimestamps.filter((timestamp) => Number.isFinite(timestamp))
        : [];

      const existing = state.ipBuckets[key];
      if (!existing) {
        state.ipBuckets[key] = {
          id: typeof bucket.id === "string" && /^[0-9a-f]{8,64}$/.test(bucket.id)
            ? bucket.id
            : createOpaqueId(),
          uploadTimestamps: [...timestamps],
          bypass: Boolean(bucket.bypass),
        };
      } else {
        existing.uploadTimestamps.push(...timestamps);
        existing.bypass = existing.bypass || Boolean(bucket.bypass);
      }
    }
  }

  if (isPlainObject(parsed.uploads)) {
    for (const [id, upload] of Object.entries(parsed.uploads)) {
      const normalized = normalizeUploadRecord(id, upload);
      if (normalized) state.uploads[id] = normalized;
    }
  }

  return state;
}

export class UploadStore {
  constructor({ uploadDir, sessionSecret = "" }) {
    this.uploadDir = uploadDir;
    this.ipHashSecret = sessionSecret;
    this.statePath = path.join(uploadDir, "state.json");
    this.pendingDir = path.join(uploadDir, "pending");
    this.tmpDir = path.join(uploadDir, "tmp");
    this.state = emptyState();
    this.writeChain = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.uploadDir, { recursive: true });
    await fs.mkdir(this.pendingDir, { recursive: true });
    await fs.mkdir(this.tmpDir, { recursive: true });

    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw);
      this.state = normalizeState(parsed, this.ipHashSecret);
      if (JSON.stringify(parsed) !== JSON.stringify(this.state)) {
        // Immediately overwrite legacy state so raw IPs and device identifiers do
        // not remain on disk after migration.
        await this.save();
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        warn("UploadStore", `Could not read upload state (${err?.code || err?.message || "parse error"}); starting fresh.`);
        // Do not keep a backup copy of a file that may contain raw IP addresses.
        await fs.rm(this.statePath, { force: true }).catch(() => {});
        this.state = emptyState();
        await this.save().catch(() => {});
      } else {
        this.state = emptyState();
      }
    }

    await this.cleanupTempDirectory();
  }

  async cleanupTempDirectory() {
    try {
      const entries = await fs.readdir(this.tmpDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        await fs.unlink(path.join(this.tmpDir, entry.name)).catch(() => {});
      }
    } catch (err) {
      warn("UploadStore", `Could not clean temporary upload directory (${err?.code || err?.message || "unknown error"}).`);
    }
  }

  async save() {
    const snapshot = JSON.stringify(this.state, null, 2);
    const run = this.writeChain.then(() => this.writeSnapshot(snapshot));
    this.writeChain = run.catch(() => {});
    return run;
  }

  async writeSnapshot(snapshot) {
    const tempFile = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tempFile, snapshot, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempFile, this.statePath);
  }

  ensureIpBucket(ipKey, now) {
    let bucket = this.state.ipBuckets[ipKey];
    if (!bucket) {
      bucket = {
        id: createOpaqueId(),
        uploadTimestamps: [],
        bypass: false,
      };
      this.state.ipBuckets[ipKey] = bucket;
    }
    bucket.uploadTimestamps = pruneTimestamps(bucket.uploadTimestamps || [], now, DAY_MS);
    return bucket;
  }

  getRateLimitStatus(ipKey, now, config) {
    const bucket = ipKey ? this.state.ipBuckets[ipKey] : null;
    const uploads = bucket ? pruneTimestamps(bucket.uploadTimestamps || [], now, DAY_MS) : [];
    if (bucket) bucket.uploadTimestamps = uploads;

    const bypass = Boolean(bucket?.bypass);
    const blocked = !bypass && uploads.length >= config.ipDailyLimit;
    const retryAfterSec = blocked
      ? retryAfterForLimit(uploads, config.ipDailyLimit, now, DAY_MS)
      : 0;

    return {
      allowed: !blocked,
      reason: blocked ? "ip" : null,
      retryAfterSec,
      ip: {
        uploads: uploads.length,
        uploadLimit: config.ipDailyLimit,
        bypass,
      },
    };
  }

  recordUploadSuccess({ ipKey, uploads, upload, now = Date.now() }) {
    if (!ipKey) throw new Error("An anonymous IP key is required to record an upload.");
    const bucket = this.ensureIpBucket(ipKey, now);
    bucket.uploadTimestamps.push(now);

    const records = Array.isArray(uploads) ? uploads : upload ? [upload] : [];
    for (const record of records) {
      const normalized = normalizeUploadRecord(record.id, record);
      if (normalized) this.state.uploads[normalized.id] = normalized;
    }
    this.trimCompletedHistory();
  }

  trimCompletedHistory() {
    const completed = Object.values(this.state.uploads)
      .filter((upload) => upload.status !== "pending")
      .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));

    for (const upload of completed.slice(COMPLETED_HISTORY_LIMIT)) {
      delete this.state.uploads[upload.id];
    }
  }

  getUpload(id) {
    return this.state.uploads[id] || null;
  }

  listUploads({ status } = {}) {
    const uploads = Object.values(this.state.uploads);
    return uploads
      .filter((upload) => !status || upload.status === status)
      .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  }

  updateUpload(id, patch) {
    const upload = this.state.uploads[id];
    if (!upload) return null;
    Object.assign(upload, patch);
    return upload;
  }

  listRateLimited(config, now = Date.now()) {
    const rows = [];

    for (const bucket of Object.values(this.state.ipBuckets)) {
      bucket.uploadTimestamps = pruneTimestamps(bucket.uploadTimestamps || [], now, DAY_MS);
      const uploads = bucket.uploadTimestamps.length;
      const limitedByUploads = uploads >= config.ipDailyLimit;
      const retryAfterSec = limitedByUploads
        ? retryAfterForLimit(bucket.uploadTimestamps, config.ipDailyLimit, now, DAY_MS)
        : 0;
      const bypass = Boolean(bucket.bypass);

      if (uploads === 0 && !bypass) continue;

      rows.push({
        id: bucket.id,
        uploads,
        uploadLimit: config.ipDailyLimit,
        bypass,
        limited: limitedByUploads && !bypass,
        retryAfterSec: bypass ? 0 : retryAfterSec,
      });
    }

    return rows.sort((a, b) => Number(b.limited) - Number(a.limited));
  }

  findIpBucketKey(publicId) {
    for (const [key, bucket] of Object.entries(this.state.ipBuckets)) {
      if (bucket.id === publicId) return key;
    }
    return null;
  }

  updateRateLimit(publicId, action, now = Date.now()) {
    const key = this.findIpBucketKey(publicId);
    if (!key) return null;
    const target = this.state.ipBuckets[key];

    if (action === "reset") {
      target.uploadTimestamps = [];
    } else if (action === "unlimit") {
      target.bypass = true;
      target.uploadTimestamps = [];
    } else if (action === "restore") {
      target.bypass = false;
    } else {
      return null;
    }

    target.updatedAt = now;
    return target;
  }
}
