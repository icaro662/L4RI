/**
 * Persistent JSON-backed store for upload devices, IP rate limits, and the
 * movie validation queue. Writes are atomic and serialized.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { warn } from "../utils/logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEVICE_ATTEMPT_LIMIT = 10;
const IP_ATTEMPT_LIMIT = 20;
const COMPLETED_HISTORY_LIMIT = 500;
const LAST_SEEN_PERSIST_INTERVAL_MS = 60 * 1000;

function emptyState() {
  return {
    version: 1,
    devices: {},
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

export class UploadStore {
  constructor({ uploadDir }) {
    this.uploadDir = uploadDir;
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
      this.state = normalizeState(parsed);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        warn("UploadStore", `Could not read upload state (${err?.code || err?.message || "parse error"}); starting fresh.`);
        try {
          await fs.rename(this.statePath, `${this.statePath}.corrupt-${Date.now()}`);
        } catch {
          // Ignore backup failure; the new state will overwrite on next save.
        }
      }
      this.state = emptyState();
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

  ensureDeviceRecord(deviceId, ip, now) {
    let device = this.state.devices[deviceId];
    if (!device) {
      device = {
        id: deviceId,
        firstSeen: now,
        lastSeen: now,
        lastIp: ip,
        uploadTimestamps: [],
        attemptTimestamps: [],
        bypass: false,
      };
      this.state.devices[deviceId] = device;
      return { device, changed: true };
    }

    let changed = false;
    if (device.lastIp !== ip) {
      device.lastIp = ip;
      changed = true;
    }
    if (!Number.isFinite(device.lastSeen) || now - device.lastSeen >= LAST_SEEN_PERSIST_INTERVAL_MS) {
      device.lastSeen = now;
      changed = true;
    }
    device.lastIp = ip;
    return { device, changed };
  }

  ensureIpBucketRecord(ip, now) {
    let bucket = this.state.ipBuckets[ip];
    if (!bucket) {
      bucket = {
        ip,
        firstSeen: now,
        lastSeen: now,
        uploadTimestamps: [],
        attemptTimestamps: [],
        bypass: false,
      };
      this.state.ipBuckets[ip] = bucket;
      return bucket;
    }
    bucket.lastSeen = now;
    return bucket;
  }

  async ensureDevice(deviceId, ip, now = Date.now()) {
    const { changed } = this.ensureDeviceRecord(deviceId, ip, now);
    if (changed) await this.save();
  }

  getRateLimitStatus(deviceId, ip, now, config) {
    const device = this.state.devices[deviceId];
    const ipBucket = this.state.ipBuckets[ip];

    const deviceUploads = device ? pruneTimestamps(device.uploadTimestamps || [], now, DAY_MS) : [];
    const deviceAttempts = device ? pruneTimestamps(device.attemptTimestamps || [], now, HOUR_MS) : [];
    const ipUploads = ipBucket ? pruneTimestamps(ipBucket.uploadTimestamps || [], now, DAY_MS) : [];
    const ipAttempts = ipBucket ? pruneTimestamps(ipBucket.attemptTimestamps || [], now, HOUR_MS) : [];

    if (device) {
      device.uploadTimestamps = deviceUploads;
      device.attemptTimestamps = deviceAttempts;
    }
    if (ipBucket) {
      ipBucket.uploadTimestamps = ipUploads;
      ipBucket.attemptTimestamps = ipAttempts;
    }

    const deviceBypass = Boolean(device?.bypass);
    const ipBypass = Boolean(ipBucket?.bypass);
    const blocks = [];

    if (!deviceBypass && deviceUploads.length >= config.deviceDailyLimit) {
      blocks.push({
        reason: "device",
        retryAfterSec: retryAfterForLimit(deviceUploads, config.deviceDailyLimit, now, DAY_MS),
      });
    }
    if (!ipBypass && ipUploads.length >= config.ipDailyLimit) {
      blocks.push({
        reason: "ip",
        retryAfterSec: retryAfterForLimit(ipUploads, config.ipDailyLimit, now, DAY_MS),
      });
    }
    if (!deviceBypass && deviceAttempts.length >= DEVICE_ATTEMPT_LIMIT) {
      blocks.push({
        reason: "device_attempts",
        retryAfterSec: retryAfterForLimit(deviceAttempts, DEVICE_ATTEMPT_LIMIT, now, HOUR_MS),
      });
    }
    if (!ipBypass && ipAttempts.length >= IP_ATTEMPT_LIMIT) {
      blocks.push({
        reason: "ip_attempts",
        retryAfterSec: retryAfterForLimit(ipAttempts, IP_ATTEMPT_LIMIT, now, HOUR_MS),
      });
    }

    const primary = blocks.sort((a, b) => b.retryAfterSec - a.retryAfterSec)[0];

    return {
      allowed: blocks.length === 0,
      reason: primary?.reason || null,
      retryAfterSec: primary?.retryAfterSec || 0,
      device: {
        uploads: deviceUploads.length,
        attempts: deviceAttempts.length,
        uploadLimit: config.deviceDailyLimit,
        attemptLimit: DEVICE_ATTEMPT_LIMIT,
        bypass: deviceBypass,
      },
      ip: {
        uploads: ipUploads.length,
        attempts: ipAttempts.length,
        uploadLimit: config.ipDailyLimit,
        attemptLimit: IP_ATTEMPT_LIMIT,
        bypass: ipBypass,
      },
    };
  }

  recordUploadSuccess({ deviceId, ip, upload, now = Date.now() }) {
    const { device } = this.ensureDeviceRecord(deviceId, ip, now);
    const bucket = this.ensureIpBucketRecord(ip, now);

    device.uploadTimestamps = pruneTimestamps(device.uploadTimestamps || [], now, DAY_MS);
    device.uploadTimestamps.push(now);
    device.attemptTimestamps = pruneTimestamps(device.attemptTimestamps || [], now, HOUR_MS);

    bucket.uploadTimestamps = pruneTimestamps(bucket.uploadTimestamps || [], now, DAY_MS);
    bucket.uploadTimestamps.push(now);
    bucket.attemptTimestamps = pruneTimestamps(bucket.attemptTimestamps || [], now, HOUR_MS);

    this.state.uploads[upload.id] = { ...upload };
    this.trimCompletedHistory();
  }

  recordAttempt(deviceId, ip, now = Date.now()) {
    const { device } = this.ensureDeviceRecord(deviceId, ip, now);
    const bucket = this.ensureIpBucketRecord(ip, now);

    device.attemptTimestamps = pruneTimestamps(device.attemptTimestamps || [], now, HOUR_MS);
    device.attemptTimestamps.push(now);
    bucket.attemptTimestamps = pruneTimestamps(bucket.attemptTimestamps || [], now, HOUR_MS);
    bucket.attemptTimestamps.push(now);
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

    for (const device of Object.values(this.state.devices)) {
      device.uploadTimestamps = pruneTimestamps(device.uploadTimestamps || [], now, DAY_MS);
      device.attemptTimestamps = pruneTimestamps(device.attemptTimestamps || [], now, HOUR_MS);
      const uploads = device.uploadTimestamps.length;
      const attempts = device.attemptTimestamps.length;
      const limitedByUploads = uploads >= config.deviceDailyLimit;
      const limitedByAttempts = attempts >= DEVICE_ATTEMPT_LIMIT;
      const retryAfterSec = Math.max(
        limitedByUploads ? retryAfterForLimit(device.uploadTimestamps, config.deviceDailyLimit, now, DAY_MS) : 0,
        limitedByAttempts ? retryAfterForLimit(device.attemptTimestamps, DEVICE_ATTEMPT_LIMIT, now, HOUR_MS) : 0,
      );

      if (limitedByUploads || limitedByAttempts || device.bypass) {
        rows.push({
          kind: "device",
          id: device.id,
          lastIp: device.lastIp || null,
          lastSeen: device.lastSeen || null,
          uploads,
          attempts,
          uploadLimit: config.deviceDailyLimit,
          attemptLimit: DEVICE_ATTEMPT_LIMIT,
          bypass: Boolean(device.bypass),
          limited: (limitedByUploads || limitedByAttempts) && !device.bypass,
          retryAfterSec: device.bypass ? 0 : retryAfterSec,
        });
      }
    }

    for (const bucket of Object.values(this.state.ipBuckets)) {
      bucket.uploadTimestamps = pruneTimestamps(bucket.uploadTimestamps || [], now, DAY_MS);
      bucket.attemptTimestamps = pruneTimestamps(bucket.attemptTimestamps || [], now, HOUR_MS);
      const uploads = bucket.uploadTimestamps.length;
      const attempts = bucket.attemptTimestamps.length;
      const limitedByUploads = uploads >= config.ipDailyLimit;
      const limitedByAttempts = attempts >= IP_ATTEMPT_LIMIT;
      const retryAfterSec = Math.max(
        limitedByUploads ? retryAfterForLimit(bucket.uploadTimestamps, config.ipDailyLimit, now, DAY_MS) : 0,
        limitedByAttempts ? retryAfterForLimit(bucket.attemptTimestamps, IP_ATTEMPT_LIMIT, now, HOUR_MS) : 0,
      );

      if (limitedByUploads || limitedByAttempts || bucket.bypass) {
        rows.push({
          kind: "ip",
          id: bucket.ip,
          lastIp: bucket.ip,
          lastSeen: bucket.lastSeen || null,
          uploads,
          attempts,
          uploadLimit: config.ipDailyLimit,
          attemptLimit: IP_ATTEMPT_LIMIT,
          bypass: Boolean(bucket.bypass),
          limited: (limitedByUploads || limitedByAttempts) && !bucket.bypass,
          retryAfterSec: bucket.bypass ? 0 : retryAfterSec,
        });
      }
    }

    return rows.sort((a, b) => Number(b.limited) - Number(a.limited));
  }

  updateRateLimit(kind, id, action, now = Date.now()) {
    let target = null;

    if (kind === "device") {
      target = this.state.devices[id];
    } else if (kind === "ip") {
      target = this.state.ipBuckets[id];
    } else {
      return null;
    }

    if (!target) return null;

    if (action === "reset") {
      target.uploadTimestamps = [];
      target.attemptTimestamps = [];
    } else if (action === "unlimit") {
      target.bypass = true;
      target.uploadTimestamps = [];
      target.attemptTimestamps = [];
    } else if (action === "restore") {
      target.bypass = false;
    } else {
      return null;
    }

    target.updatedAt = now;
    return target;
  }
}

function normalizeState(parsed) {
  const state = emptyState();
  if (!isPlainObject(parsed)) return state;

  if (isPlainObject(parsed.devices)) {
    for (const [id, device] of Object.entries(parsed.devices)) {
      if (!isPlainObject(device)) continue;
      state.devices[id] = {
        id,
        firstSeen: Number(device.firstSeen) || Date.now(),
        lastSeen: Number(device.lastSeen) || Date.now(),
        lastIp: typeof device.lastIp === "string" ? device.lastIp : null,
        uploadTimestamps: Array.isArray(device.uploadTimestamps) ? device.uploadTimestamps : [],
        attemptTimestamps: Array.isArray(device.attemptTimestamps) ? device.attemptTimestamps : [],
        bypass: Boolean(device.bypass),
      };
    }
  }

  if (isPlainObject(parsed.ipBuckets)) {
    for (const [ip, bucket] of Object.entries(parsed.ipBuckets)) {
      if (!isPlainObject(bucket)) continue;
      state.ipBuckets[ip] = {
        ip,
        firstSeen: Number(bucket.firstSeen) || Date.now(),
        lastSeen: Number(bucket.lastSeen) || Date.now(),
        uploadTimestamps: Array.isArray(bucket.uploadTimestamps) ? bucket.uploadTimestamps : [],
        attemptTimestamps: Array.isArray(bucket.attemptTimestamps) ? bucket.attemptTimestamps : [],
        bypass: Boolean(bucket.bypass),
      };
    }
  }

  if (isPlainObject(parsed.uploads)) {
    for (const [id, upload] of Object.entries(parsed.uploads)) {
      if (!isPlainObject(upload)) continue;
      state.uploads[id] = upload;
    }
  }

  return state;
}
