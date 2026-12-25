import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { UploadStore } from "../services/uploadStore.js";
import { UploadService, UploadError } from "../services/uploadService.js";
import { AdminAuth } from "../web/adminAuth.js";
import { getWebConfig } from "../web/config.js";
import { createOpaqueId, deriveIpKey } from "../web/privacy.js";
import { createWebApp } from "../web/server.js";

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "l4ri-web-test-"));
}

function makeConfig(root, overrides = {}) {
  return {
    webPort: 0,
    adminPassword: "test-password",
    sessionSecret: "0123456789abcdef0123456789abcdef",
    uploadDir: path.join(root, "uploads"),
    mediaDir: path.join(root, "movies"),
    minBytes: 12,
    maxBytes: 4096,
    reserveBytes: 10 * 1024 ** 3,
    safetyMarginBytes: 0,
    ipDailyLimit: 2,
    maxFiles: 3,
    maxConcurrent: 1,
    cookieSecure: false,
    trustProxy: false,
    ...overrides,
  };
}

function mp4Bytes() {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x00, 0x00,
  ]);
}

function makeMultipartBatch(files, { boundary = "----l4riTestBoundary" } = {}) {
  const chunks = [];
  for (const file of files) {
    const fieldName = file.fieldName || "files";
    const contentType = file.contentType || "video/mp4";
    const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
    chunks.push(Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${fieldName}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    ));
    chunks.push(content);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function makeMultipart({ filename, content, contentType = "video/mp4", boundary = "----l4riTestBoundary" }) {
  return makeMultipartBatch([{ fieldName: "file", filename, content, contentType }], { boundary });
}

function cookiePair(response) {
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.length > 0, "expected a Set-Cookie header");
  return cookies[0].split(";")[0];
}

async function postUpload(base, multipart, headers = {}) {
  return fetch(`${base}/api/upload`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": multipart.contentType,
      "content-length": String(multipart.body.length),
    },
    body: multipart.body,
  });
}

test("web config defaults to 350 MiB to 3 GiB uploads, 3 files per batch, and a 1 GiB safety margin", () => {
  const keys = [
    "UPLOAD_MIN_BYTES",
    "UPLOAD_MAX_BYTES",
    "UPLOAD_SAFETY_MARGIN_BYTES",
    "UPLOAD_IP_DAILY_LIMIT",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  for (const key of keys) delete process.env[key];

  try {
    const config = getWebConfig();
    assert.equal(config.minBytes, 350 * 1024 ** 2);
    assert.equal(config.maxBytes, 3 * 1024 ** 3);
    assert.equal(config.maxFiles, 3);
    assert.equal(config.safetyMarginBytes, 1024 ** 3);
    assert.equal(config.ipDailyLimit, 2);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("privacy helpers derive opaque keyed IP buckets without exposing raw addresses", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const key = deriveIpKey("::ffff:203.0.113.42", secret, "upload-rate-limit");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(deriveIpKey("203.0.113.42", secret, "upload-rate-limit"), key);
  assert.notEqual(deriveIpKey("203.0.113.42", secret, "admin-login"), key);
  assert.notEqual(deriveIpKey("203.0.113.42", "another-secret-0123456789abcd", "upload-rate-limit"), key);
  assert.equal(key.includes("203.0.113.42"), false);
  assert.match(createOpaqueId(), /^[0-9a-f]{18}$/);
});

test("store migrates v1 raw IP/device state to anonymous hashed buckets without backups", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root);
    await fs.mkdir(config.uploadDir, { recursive: true });
    const now = Date.now();
    const legacyState = {
      version: 1,
      devices: {
        "device-raw-1": {
          id: "device-raw-1",
          firstSeen: now,
          lastSeen: now,
          lastIp: "203.0.113.42",
          uploadTimestamps: [now],
          attemptTimestamps: [now],
          bypass: false,
        },
      },
      ipBuckets: {
        "203.0.113.42": {
          ip: "203.0.113.42",
          firstSeen: now,
          lastSeen: now,
          uploadTimestamps: [now],
          attemptTimestamps: [now],
          bypass: false,
        },
      },
      uploads: {
        "legacy-1": {
          id: "legacy-1",
          originalName: "Legacy.mp4",
          storedName: "legacy-1.mp4",
          size: 16,
          uploadedAt: new Date(now).toISOString(),
          status: "rejected",
          deviceId: "device-raw-1",
          ip: "203.0.113.42",
          userAgent: "LegacyBrowser",
        },
      },
    };
    const statePath = path.join(config.uploadDir, "state.json");
    await fs.writeFile(statePath, JSON.stringify(legacyState, null, 2));

    const store = new UploadStore(config);
    await store.init();

    const rawState = await fs.readFile(statePath, "utf8");
    const migrated = JSON.parse(rawState);
    assert.equal(migrated.version, 2);
    assert.equal("devices" in migrated, false);

    const expectedKey = deriveIpKey("203.0.113.42", config.sessionSecret, "upload-rate-limit");
    assert.deepEqual(Object.keys(migrated.ipBuckets), [expectedKey]);
    const bucket = migrated.ipBuckets[expectedKey];
    assert.match(bucket.id, /^[0-9a-f]{18}$/);
    assert.equal("ip" in bucket, false);
    assert.equal("attemptTimestamps" in bucket, false);
    assert.equal("lastIp" in bucket, false);

    const upload = migrated.uploads["legacy-1"];
    assert.equal("deviceId" in upload, false);
    assert.equal("ip" in upload, false);
    assert.equal("userAgent" in upload, false);

    for (const forbidden of [
      "203.0.113.42",
      "device-raw-1",
      "LegacyBrowser",
      "attemptTimestamps",
      "lastIp",
    ]) {
      assert.equal(rawState.includes(forbidden), false, `migration leaked ${forbidden}`);
    }

    const entries = await fs.readdir(config.uploadDir);
    assert.equal(entries.some((name) => name.includes("corrupt") || name.includes("backup")), false);
    assert.equal(store.getUpload("legacy-1").status, "rejected");
    assert.equal(store.getRateLimitStatus(expectedKey, Date.now(), config).ip.uploads, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("store enforces IP-only limits, counts batches once, and supports anonymous admin actions", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root, { ipDailyLimit: 2 });
    const store = new UploadStore(config);
    await store.init();
    const ipKey = deriveIpKey("198.51.100.7", config.secret ?? config.sessionSecret, "upload-rate-limit");
    const now = Date.now();

    assert.equal(store.getRateLimitStatus(ipKey, now, config).allowed, true);

    store.recordUploadSuccess({
      ipKey,
      now,
      uploads: [
        { id: "u1", originalName: "A.mp4", storedName: "u1.mp4", size: 16, status: "pending", uploadedAt: new Date(now).toISOString() },
        { id: "u2", originalName: "B.mp4", storedName: "u2.mp4", size: 16, status: "pending", uploadedAt: new Date(now).toISOString() },
      ],
    });
    await store.save();

    let status = store.getRateLimitStatus(ipKey, now + 1, config);
    assert.equal(status.allowed, true);
    assert.equal(status.ip.uploads, 1);
    assert.equal("device" in status, false);

    store.recordUploadSuccess({
      ipKey,
      now: now + 2,
      upload: { id: "u3", originalName: "C.mp4", storedName: "u3.mp4", size: 16, status: "pending", uploadedAt: new Date(now + 2).toISOString() },
    });
    await store.save();

    status = store.getRateLimitStatus(ipKey, now + 3, config);
    assert.equal(status.allowed, false);
    assert.equal(status.reason, "ip");
    assert.ok(status.retryAfterSec > 0);

    let rows = store.listRateLimited(config, now + 3);
    assert.equal(rows.length, 1);
    assert.match(rows[0].id, /^[0-9a-f]{18}$/);
    assert.notEqual(rows[0].id, ipKey);
    assert.equal(rows[0].uploads, 2);
    assert.equal(rows[0].limited, true);
    assert.equal("kind" in rows[0], false);
    assert.equal("lastIp" in rows[0], false);

    assert.ok(store.updateRateLimit(rows[0].id, "unlimit", now + 4));
    await store.save();
    assert.equal(store.getRateLimitStatus(ipKey, now + 4, config).allowed, true);

    store.recordUploadSuccess({
      ipKey,
      now: now + 5,
      upload: { id: "u4", originalName: "D.mp4", storedName: "u4.mp4", size: 16, status: "pending", uploadedAt: new Date(now + 5).toISOString() },
    });
    rows = store.listRateLimited(config, now + 6);
    assert.equal(rows[0].bypass, true);
    assert.equal(rows[0].uploads, 1);

    assert.ok(store.updateRateLimit(rows[0].id, "restore", now + 7));
    await store.save();
    const restored = store.getRateLimitStatus(ipKey, now + 7, config);
    assert.equal(restored.ip.bypass, false);
    assert.equal(restored.allowed, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("upload service approves, rejects, renames, validates names, and enforces storage limits", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root, { ipDailyLimit: 5 });
    const store = new UploadStore(config);
    const service = new UploadService(config, store);
    await service.init();
    const ipKey = deriveIpKey("192.0.2.10", config.sessionSecret, "upload-rate-limit");

    const pendingFile1 = path.join(service.pendingDir, "pending-1.mp4");
    await fs.writeFile(pendingFile1, mp4Bytes());
    store.recordUploadSuccess({
      ipKey,
      upload: {
        id: "pending-1",
        originalName: "My Movie.mp4",
        storedName: "pending-1.mp4",
        size: 16,
        status: "pending",
        uploadedAt: new Date().toISOString(),
      },
    });
    await store.save();

    const approved = await service.approveUpload("pending-1");
    assert.equal(approved.status, "approved");
    assert.equal(approved.approvedName, "My Movie.mp4");
    await fs.access(path.join(config.mediaDir, "My Movie.mp4"));
    await assert.rejects(fs.access(pendingFile1));

    const movies = await service.listMoviesWithDetails("My Movie.mp4");
    assert.equal(movies.length, 1);
    assert.equal(movies[0].active, true);

    const renamed = await service.renameMovie("My Movie.mp4", "Renamed Movie.mp4");
    assert.deepEqual(renamed, { oldName: "My Movie.mp4", newName: "Renamed Movie.mp4" });
    await assert.rejects(fs.access(path.join(config.mediaDir, "My Movie.mp4")));
    await fs.access(path.join(config.mediaDir, "Renamed Movie.mp4"));
    assert.deepEqual(await service.renameMovie("Renamed Movie.mp4", "Renamed Movie.mp4"), {
      oldName: "Renamed Movie.mp4",
      newName: "Renamed Movie.mp4",
    });

    await fs.writeFile(path.join(config.mediaDir, "Taken.mp4"), mp4Bytes());
    await assert.rejects(
      service.renameMovie("Renamed Movie.mp4", "Taken.mp4"),
      (err) => err instanceof UploadError && err.status === 409 && err.code === "MOVIE_EXISTS",
    );
    await assert.rejects(
      service.renameMovie("Renamed Movie.mp4", "../escape.mp4"),
      (err) => err instanceof UploadError && err.status === 400,
    );

    const pendingFile2 = path.join(service.pendingDir, "pending-2.mp4");
    await fs.writeFile(pendingFile2, mp4Bytes());
    store.recordUploadSuccess({
      ipKey,
      upload: {
        id: "pending-2",
        originalName: "Reject Me.mp4",
        storedName: "pending-2.mp4",
        size: 16,
        status: "pending",
        uploadedAt: new Date().toISOString(),
      },
    });
    await store.save();

    const rejected = await service.rejectUpload("pending-2");
    assert.equal(rejected.status, "rejected");
    await assert.rejects(fs.access(pendingFile2));
    await assert.rejects(service.rejectUpload("pending-2"), (err) => err instanceof UploadError && err.status === 409);

    await service.deleteMovie("Renamed Movie.mp4");
    await assert.rejects(fs.access(path.join(config.mediaDir, "Renamed Movie.mp4")));
    await assert.rejects(service.deleteMovie("../escape.mp4"), (err) => err instanceof UploadError && err.status === 400);

    const tinyConfig = makeConfig(path.join(root, "tiny"), { reserveBytes: 0 });
    const tinyStore = new UploadStore(tinyConfig);
    const tinyService = new UploadService(tinyConfig, tinyStore);
    await tinyService.init();
    await assert.rejects(
      tinyService.assertStorageForUpload(1),
      (err) => err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE" && err.status === 507,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("storage available is the lower of directory cap remaining and disk free minus safety margin", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root, {
      reserveBytes: 1000,
      safetyMarginBytes: 200,
    });
    const store = new UploadStore(config);
    const service = new UploadService(config, store);
    await service.init();

    await fs.writeFile(path.join(config.uploadDir, "existing.bin"), Buffer.alloc(400));

    service.getFilesystemStats = async () => ({ totalBytes: 10000, freeBytes: 700 });
    let info = await service.getStorageInfo();
    assert.equal(info.uploadDirUsedBytes, 400);
    assert.equal(info.capRemainingBytes, 600);
    assert.equal(info.diskAvailableBytes, 500);
    assert.equal(info.usableBytes, 500);
    await service.assertStorageForUpload(500);
    await assert.rejects(
      service.assertStorageForUpload(501),
      (err) => err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE",
    );

    service.getFilesystemStats = async () => ({ totalBytes: 10000, freeBytes: 2000 });
    info = await service.getStorageInfo();
    assert.equal(info.capRemainingBytes, 600);
    assert.equal(info.diskAvailableBytes, 1800);
    assert.equal(info.usableBytes, 600);
    await service.assertStorageForUpload(600);
    await assert.rejects(
      service.assertStorageForUpload(601),
      (err) => err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE",
    );

    service.getFilesystemStats = async () => ({ totalBytes: 10000, freeBytes: 200 });
    info = await service.getStorageInfo();
    assert.equal(info.diskAvailableBytes, 0);
    assert.equal(info.usableBytes, 0);
    await assert.rejects(
      service.assertStorageForUpload(1),
      (err) => err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE",
    );

    await fs.writeFile(path.join(config.uploadDir, "over-cap.bin"), Buffer.alloc(700));
    service.getFilesystemStats = async () => ({ totalBytes: 10000, freeBytes: 9000 });
    await assert.rejects(
      service.assertStorageForUpload(0),
      (err) => err instanceof UploadError && err.code === "INSUFFICIENT_STORAGE",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("web app supports batch uploads, anonymous IP state, admin auth/CSRF, rename, queue actions, and rate limits", async () => {
  const root = await makeTempDir();
  const server = await (async () => {
    const config = makeConfig(root, { ipDailyLimit: 2, maxFiles: 3 });
    const store = new UploadStore(config);
    const uploadService = new UploadService(config, store);
    await uploadService.init();
    const auth = new AdminAuth(config);
    const app = createWebApp({ config, store, uploadService, auth });
    const instance = app.listen(0, "127.0.0.1");
    await once(instance, "listening");
    return { instance, config, store, uploadService };
  })();

  const { instance, config } = server;
  const base = `http://127.0.0.1:${instance.address().port}`;
  const localKey = deriveIpKey("127.0.0.1", config.sessionSecret, "upload-rate-limit");
  const seededKey = deriveIpKey("203.0.113.42", config.sessionSecret, "upload-rate-limit");

  try {
    const uploadPage = await fetch(`${base}/upload`);
    assert.equal(uploadPage.status, 200);
    assert.equal(uploadPage.headers.getSetCookie().length, 0, "upload page must not set device cookies");
    const uploadHtml = await uploadPage.text();
    assert.match(uploadHtml, /Enviar um filme/);
    assert.match(uploadHtml, /lang="pt-BR"/);
    assert.match(uploadHtml, /id="file-input"[^>]*multiple/);
    assert.match(uploadHtml, /até <strong>3 arquivos/);
    assert.doesNotMatch(uploadHtml, /id="upload-config"/);

    const statusRes = await fetch(`${base}/api/upload/status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers.getSetCookie().length, 0, "status must not set device cookies");
    const statusBody = await statusRes.json();
    assert.equal(statusBody.rateLimit.allowed, true);
    assert.equal(statusBody.minBytes, 12);
    assert.equal(statusBody.maxFiles, 3);

    const badMultipart = makeMultipart({ filename: "bad.mp4", content: Buffer.from("not an mp4 file") });
    const badRes = await postUpload(base, badMultipart);
    assert.equal(badRes.status, 415);
    const badBody = await badRes.json();
    assert.equal(badBody.code, "INVALID_MP4");
    assert.equal(JSON.stringify(badBody).includes("protocol"), false);
    assert.equal(server.store.getRateLimitStatus(localKey, Date.now(), config).ip.uploads, 0);

    const batchMultipart = makeMultipartBatch([
      { filename: "First.mp4", content: mp4Bytes() },
      { filename: "Second Movie.mp4", content: mp4Bytes() },
    ]);
    const batchRes = await postUpload(base, batchMultipart);
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.headers.getSetCookie().length, 0, "upload response must not set device cookies");
    const batchBody = await batchRes.json();
    assert.equal(batchBody.ok, true);
    assert.equal(batchBody.uploads.length, 2);
    assert.deepEqual(batchBody.uploads.map((entry) => entry.originalName), ["First.mp4", "Second Movie.mp4"]);
    for (const upload of batchBody.uploads) {
      assert.equal(upload.status, "pending");
      await fs.access(path.join(config.uploadDir, "pending", `${upload.id}.mp4`));
    }
    assert.equal(JSON.stringify(batchBody).includes("protocol"), false);
    assert.equal(server.store.getRateLimitStatus(localKey, Date.now(), config).ip.uploads, 1);

    const tooManyMultipart = makeMultipartBatch([
      { filename: "A.mp4", content: mp4Bytes() },
      { filename: "B.mp4", content: mp4Bytes() },
      { filename: "C.mp4", content: mp4Bytes() },
      { filename: "D.mp4", content: mp4Bytes() },
    ]);
    const tooManyRes = await postUpload(base, tooManyMultipart);
    assert.equal(tooManyRes.status, 400);
    assert.equal((await tooManyRes.json()).code, "TOO_MANY_FILES");
    assert.equal(server.store.getRateLimitStatus(localKey, Date.now(), config).ip.uploads, 1);

    const singleMultipart = makeMultipart({ filename: "Third.mp4", content: mp4Bytes() });
    const singleRes = await postUpload(base, singleMultipart);
    assert.equal(singleRes.status, 201);
    const singleBody = await singleRes.json();
    assert.equal(singleBody.uploads.length, 1);
    assert.equal(server.store.getRateLimitStatus(localKey, Date.now(), config).ip.uploads, 2);

    const limitedRes = await postUpload(base, singleMultipart);
    assert.equal(limitedRes.status, 429);
    const limitedBody = await limitedRes.json();
    assert.equal(limitedBody.code, "RATE_LIMITED");
    assert.ok(limitedBody.retryAfterSec > 0);

    assert.equal((await fetch(`${base}/admin/api/state`)).status, 401);

    const loginRes = await fetch(`${base}/admin/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-password",
    });
    assert.equal(loginRes.status, 303);
    const adminCookie = cookiePair(loginRes);

    const adminPage = await fetch(`${base}/admin`, { headers: { cookie: adminCookie } });
    assert.equal(adminPage.status, 200);
    const adminHtml = await adminPage.text();
    assert.ok(adminHtml.indexOf("storage-card") < adminHtml.indexOf("active-uploads-card"));
    assert.match(adminHtml, /Watch party/);

    server.store.recordUploadSuccess({
      ipKey: seededKey,
      upload: {
        id: "seed-ip-1",
        originalName: "Seed 1.mp4",
        storedName: "seed-ip-1.mp4",
        size: 16,
        status: "rejected",
        uploadedAt: new Date().toISOString(),
      },
    });
    await server.store.save();

    const stateRes = await fetch(`${base}/admin/api/state`, { headers: { cookie: adminCookie } });
    assert.equal(stateRes.status, 200);
    const stateBody = await stateRes.json();
    assert.ok(stateBody.csrfToken);
    assert.equal(stateBody.queue.length, 4);
    const pendingEntry = stateBody.queue.find((entry) => entry.id === batchBody.uploads[0].id);
    assert.ok(pendingEntry);
    assert.equal(pendingEntry.status, "pending");
    for (const key of ["ip", "maskedIp", "deviceId", "key"]) {
      assert.equal(key in pendingEntry, false);
    }

    assert.equal(stateBody.rateLimits.length, 2);
    for (const row of stateBody.rateLimits) {
      assert.match(row.id, /^[0-9a-f]{18}$/);
      assert.match(row.label, /^Anonymous IP #[0-9a-f]{8}$/);
      for (const forbidden of ["kind", "ip", "maskedIp", "lastIp", "key"]) {
        assert.equal(forbidden in row, false);
      }
    }
    const localRow = stateBody.rateLimits.find((row) => row.uploads === 2);
    assert.ok(localRow);
    assert.equal(localRow.limited, true);
    const seededRow = stateBody.rateLimits.find((row) => row.uploads === 1);
    assert.ok(seededRow);

    for (const forbidden of [
      "127.0.0.1",
      "203.0.113.42",
      localKey,
      seededKey,
    ]) {
      assert.equal(JSON.stringify(stateBody).includes(forbidden), false, `admin state leaked ${forbidden}`);
    }

    const rateLimitActionRes = await fetch(
      `${base}/admin/api/rate-limits/${encodeURIComponent(seededRow.id)}`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          "content-type": "application/json",
          "x-csrf-token": stateBody.csrfToken,
        },
        body: JSON.stringify({ action: "unlimit" }),
      },
    );
    assert.equal(rateLimitActionRes.status, 200);
    const rateLimitActionBody = await rateLimitActionRes.json();
    const updatedSeededRow = rateLimitActionBody.rateLimits.find((row) => row.id === seededRow.id);
    assert.equal(updatedSeededRow.bypass, true);
    assert.equal("lastIp" in updatedSeededRow, false);
    assert.equal(JSON.stringify(rateLimitActionBody).includes("203.0.113.42"), false);

    server.store.recordUploadSuccess({
      ipKey: seededKey,
      upload: {
        id: "seed-ip-2",
        originalName: "Seed 2.mp4",
        storedName: "seed-ip-2.mp4",
        size: 16,
        status: "rejected",
        uploadedAt: new Date().toISOString(),
      },
    });
    const unlimitedRow = server.store.listRateLimited(config).find((row) => row.id === seededRow.id);
    assert.equal(unlimitedRow.bypass, true);
    assert.equal(unlimitedRow.uploads, 1);

    const restoreRes = await fetch(
      `${base}/admin/api/rate-limits/${encodeURIComponent(seededRow.id)}`,
      {
        method: "POST",
        headers: {
          cookie: adminCookie,
          "content-type": "application/json",
          "x-csrf-token": stateBody.csrfToken,
        },
        body: JSON.stringify({ action: "restore" }),
      },
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(
      (await restoreRes.json()).rateLimits.find((row) => row.id === seededRow.id).bypass,
      false,
    );

    const firstUploadId = batchBody.uploads[0].id;
    const downloadRes = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(firstUploadId)}/download`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(downloadRes.status, 200);
    assert.match(downloadRes.headers.get("content-disposition") || "", /attachment/);
    assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), mp4Bytes());

    const noCsrf = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(firstUploadId)}/approve`, {
      method: "POST",
      headers: { cookie: adminCookie, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(noCsrf.status, 403);

    const approveRes = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(firstUploadId)}/approve`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: "{}",
    });
    assert.equal(approveRes.status, 200);
    assert.equal((await approveRes.json()).upload.status, "approved");
    await fs.access(path.join(config.mediaDir, "First.mp4"));

    const renameRes = await fetch(`${base}/admin/api/movies/rename`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: JSON.stringify({ movie: "First.mp4", newName: "Renamed Movie.mp4" }),
    });
    assert.equal(renameRes.status, 200);
    await assert.rejects(fs.access(path.join(config.mediaDir, "First.mp4")));
    await fs.access(path.join(config.mediaDir, "Renamed Movie.mp4"));

    await fs.writeFile(path.join(config.mediaDir, "Existing.mp4"), mp4Bytes());
    const conflictRes = await fetch(`${base}/admin/api/movies/rename`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: JSON.stringify({ movie: "Renamed Movie.mp4", newName: "Existing.mp4" }),
    });
    assert.equal(conflictRes.status, 409);

    const badRenameRes = await fetch(`${base}/admin/api/movies/rename`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: JSON.stringify({ movie: "Renamed Movie.mp4", newName: "../escape.mp4" }),
    });
    assert.equal(badRenameRes.status, 400);

    const secondUploadId = batchBody.uploads[1].id;
    const rejectRes = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(secondUploadId)}/reject`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: "{}",
    });
    assert.equal(rejectRes.status, 200);
    assert.equal((await rejectRes.json()).upload.status, "rejected");
    await assert.rejects(fs.access(path.join(config.uploadDir, "pending", `${secondUploadId}.mp4`)));

    const deleteRes = await fetch(`${base}/admin/api/movies/delete`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: JSON.stringify({ movie: "Renamed Movie.mp4" }),
    });
    assert.equal(deleteRes.status, 200);
    await assert.rejects(fs.access(path.join(config.mediaDir, "Renamed Movie.mp4")));
  } finally {
    instance.close();
    await once(instance, "close");
    await fs.rm(root, { recursive: true, force: true });
  }
});
