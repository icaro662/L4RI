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
import { maskIp } from "../web/privacy.js";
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
    deviceDailyLimit: 1,
    ipDailyLimit: 2,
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

function makeMultipart({ filename, content, contentType = "video/mp4", boundary = "----l4riTestBoundary" }) {
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, content, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function cookiePair(response) {
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.length > 0, "expected a Set-Cookie header");
  return cookies[0].split(";")[0];
}

test("web config defaults to 350 MiB to 3 GiB uploads and a 1 GiB safety margin", () => {
  const keys = ["UPLOAD_MIN_BYTES", "UPLOAD_MAX_BYTES", "UPLOAD_SAFETY_MARGIN_BYTES"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  for (const key of keys) delete process.env[key];

  try {
    const config = getWebConfig();
    assert.equal(config.minBytes, 350 * 1024 ** 2);
    assert.equal(config.maxBytes, 3 * 1024 ** 3);
    assert.equal(config.safetyMarginBytes, 1024 ** 3);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("IP masking hides host identifiers for IPv4 and IPv6", () => {
  assert.equal(maskIp("203.0.113.42"), "203.0.x.x");
  assert.equal(maskIp("::ffff:198.51.100.7"), "198.51.x.x");
  assert.equal(maskIp("2001:db8:abcd:1122::1"), "2001:db8:…");
  assert.equal(maskIp("unknown"), "unknown");
  assert.equal(maskIp(""), "unknown");
});

test("store enforces device and IP limits and supports admin unlimit", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root, { deviceDailyLimit: 1, ipDailyLimit: 2 });
    const store = new UploadStore(config);
    await store.init();

    assert.equal(store.getRateLimitStatus("dev1", "1.2.3.4", Date.now(), config).allowed, true);

    store.recordUploadSuccess({
      deviceId: "dev1",
      ip: "1.2.3.4",
      upload: { id: "u1", uploadedAt: new Date().toISOString(), status: "pending" },
    });
    await store.save();

    const dev1Status = store.getRateLimitStatus("dev1", "1.2.3.4", Date.now(), config);
    assert.equal(dev1Status.allowed, false);
    assert.equal(dev1Status.reason, "device");
    assert.ok(dev1Status.retryAfterSec > 0);

    assert.equal(store.getRateLimitStatus("dev2", "1.2.3.4", Date.now(), config).allowed, true);

    store.recordUploadSuccess({
      deviceId: "dev2",
      ip: "1.2.3.4",
      upload: { id: "u2", uploadedAt: new Date().toISOString(), status: "pending" },
    });
    await store.save();

    const dev3Status = store.getRateLimitStatus("dev3", "1.2.3.4", Date.now(), config);
    assert.equal(dev3Status.allowed, false);
    assert.equal(dev3Status.reason, "ip");

    assert.ok(store.updateRateLimit("device", "dev1", "unlimit"));
    assert.equal(store.getRateLimitStatus("dev3", "1.2.3.4", Date.now(), config).reason, "ip");
    assert.ok(store.updateRateLimit("ip", "1.2.3.4", "unlimit"));
    await store.save();

    assert.equal(store.getRateLimitStatus("dev3", "1.2.3.4", Date.now(), config).allowed, true);
    assert.ok(store.listRateLimited(config).some((row) => row.kind === "device" && row.bypass));

    assert.ok(store.updateRateLimit("device", "dev1", "restore"));
    await store.save();
    assert.equal(store.getRateLimitStatus("dev1", "1.2.3.4", Date.now(), config).device.bypass, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("upload service approves, rejects, validates names, and enforces storage limits", async () => {
  const root = await makeTempDir();
  try {
    const config = makeConfig(root, { deviceDailyLimit: 5, ipDailyLimit: 5 });
    const store = new UploadStore(config);
    const service = new UploadService(config, store);
    await service.init();

    const pendingFile1 = path.join(service.pendingDir, "pending-1.mp4");
    await fs.writeFile(pendingFile1, mp4Bytes());
    store.recordUploadSuccess({
      deviceId: "dev1",
      ip: "1.2.3.4",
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

    const pendingFile2 = path.join(service.pendingDir, "pending-2.mp4");
    await fs.writeFile(pendingFile2, mp4Bytes());
    store.recordUploadSuccess({
      deviceId: "dev2",
      ip: "1.2.3.4",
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

    await service.deleteMovie("My Movie.mp4");
    await assert.rejects(fs.access(path.join(config.mediaDir, "My Movie.mp4")));
    await assert.rejects(service.deleteMovie("../escape.mp4"), (err) => err instanceof UploadError && err.status === 400);

    const tinyConfig = makeConfig(path.join(root, "tiny"), {
      reserveBytes: 0,
    });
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

test("web app supports public upload, admin auth/CSRF, queue actions, and rate limits", async () => {
  const root = await makeTempDir();
  const server = await (async () => {
    const config = makeConfig(root);
    const store = new UploadStore(config);
    const uploadService = new UploadService(config, store);
    await uploadService.init();
    const auth = new AdminAuth(config);
    const app = createWebApp({ config, store, uploadService, auth });
    const instance = app.listen(0, "127.0.0.1");
    await once(instance, "listening");
    return { instance, config, store, uploadService };
  })();

  const { instance } = server;
  const base = `http://127.0.0.1:${instance.address().port}`;

  try {
    const uploadPage = await fetch(`${base}/upload`);
    assert.equal(uploadPage.status, 200);
    const uploadHtml = await uploadPage.text();
    assert.match(uploadHtml, /Enviar um filme/);
    assert.match(uploadHtml, /lang="pt-BR"/);
    assert.doesNotMatch(uploadHtml, /id="upload-config"/);
    const deviceCookie = cookiePair(uploadPage);

    const statusRes = await fetch(`${base}/api/upload/status`, { headers: { cookie: deviceCookie } });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.rateLimit.allowed, true);
    assert.equal(statusBody.minBytes, 12);

    const multipart = makeMultipart({ filename: "Test Movie.mp4", content: mp4Bytes() });
    const uploadRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        cookie: deviceCookie,
        "content-type": multipart.contentType,
        "content-length": String(multipart.body.length),
      },
      body: multipart.body,
    });
    assert.equal(uploadRes.status, 201);
    const uploadBody = await uploadRes.json();
    assert.equal(uploadBody.ok, true);
    assert.equal(uploadBody.upload.status, "pending");
    assert.equal(uploadBody.upload.originalName, "Test Movie.mp4");

    const uploadId = uploadBody.upload.id;
    await fs.access(path.join(server.config.uploadDir, "pending", `${uploadId}.mp4`));
    await assert.rejects(fs.access(path.join(server.config.mediaDir, "Test Movie.mp4")));

    const limitedRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        cookie: deviceCookie,
        "content-type": multipart.contentType,
        "content-length": String(multipart.body.length),
      },
      body: multipart.body,
    });
    assert.equal(limitedRes.status, 429);
    const limitedBody = await limitedRes.json();
    assert.equal(limitedBody.code, "RATE_LIMITED");

    const invalidPage = await fetch(`${base}/upload`);
    const invalidDeviceCookie = cookiePair(invalidPage);
    const badMultipart = makeMultipart({ filename: "bad.mp4", content: Buffer.from("not an mp4 file") });
    const badRes = await fetch(`${base}/api/upload`, {
      method: "POST",
      headers: {
        cookie: invalidDeviceCookie,
        "content-type": badMultipart.contentType,
        "content-length": String(badMultipart.body.length),
      },
      body: badMultipart.body,
    });
    assert.equal(badRes.status, 415);
    const badBody = await badRes.json();
    assert.equal(badBody.code, "INVALID_MP4");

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
      deviceId: "seed-ip-device-1",
      ip: "203.0.113.42",
      upload: {
        id: "seed-ip-1",
        originalName: "Seed 1.mp4",
        storedName: "seed-ip-1.mp4",
        size: 16,
        status: "rejected",
        uploadedAt: new Date().toISOString(),
      },
    });
    server.store.recordUploadSuccess({
      deviceId: "seed-ip-device-2",
      ip: "203.0.113.42",
      upload: {
        id: "seed-ip-2",
        originalName: "Seed 2.mp4",
        storedName: "seed-ip-2.mp4",
        size: 16,
        status: "rejected",
        uploadedAt: new Date().toISOString(),
      },
    });

    const stateRes = await fetch(`${base}/admin/api/state`, { headers: { cookie: adminCookie } });
    assert.equal(stateRes.status, 200);
    const stateBody = await stateRes.json();
    assert.ok(stateBody.csrfToken);
    const queueEntry = stateBody.queue.find((entry) => entry.id === uploadId && entry.status === "pending");
    assert.ok(queueEntry);
    assert.equal("ip" in queueEntry, false);
    assert.equal(queueEntry.maskedIp, "127.0.x.x");

    const deviceRow = stateBody.rateLimits.find((row) => row.kind === "device");
    assert.ok(deviceRow);
    assert.equal("lastIp" in deviceRow, false);
    assert.equal(deviceRow.maskedIp, "127.0.x.x");
    assert.match(deviceRow.label, /^Device .+…$/);

    const ipRow = stateBody.rateLimits.find((row) => row.kind === "ip");
    assert.ok(ipRow);
    assert.equal("lastIp" in ipRow, false);
    assert.equal(ipRow.maskedIp, "203.0.x.x");
    assert.equal(ipRow.label, "203.0.x.x");
    assert.equal(JSON.stringify(stateBody).includes("127.0.0.1"), false);
    assert.equal(JSON.stringify(stateBody).includes("203.0.113.42"), false);

    const rateLimitActionRes = await fetch(
      `${base}/admin/api/rate-limits/ip/${encodeURIComponent(ipRow.id)}`,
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
    const updatedIpRow = rateLimitActionBody.rateLimits.find((row) => row.kind === "ip");
    assert.equal(updatedIpRow.bypass, true);
    assert.equal("lastIp" in updatedIpRow, false);
    assert.equal(JSON.stringify(rateLimitActionBody).includes("203.0.113.42"), false);

    const downloadRes = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(uploadId)}/download`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(downloadRes.status, 200);
    assert.match(downloadRes.headers.get("content-disposition") || "", /attachment/);
    assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), mp4Bytes());

    const noCsrf = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(uploadId)}/approve`, {
      method: "POST",
      headers: { cookie: adminCookie, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(noCsrf.status, 403);

    const approveRes = await fetch(`${base}/admin/api/uploads/${encodeURIComponent(uploadId)}/approve`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: "{}",
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.upload.status, "approved");
    await fs.access(path.join(server.config.mediaDir, "Test Movie.mp4"));

    const deleteRes = await fetch(`${base}/admin/api/movies/delete`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        "content-type": "application/json",
        "x-csrf-token": stateBody.csrfToken,
      },
      body: JSON.stringify({ movie: "Test Movie.mp4" }),
    });
    assert.equal(deleteRes.status, 200);
    await assert.rejects(fs.access(path.join(server.config.mediaDir, "Test Movie.mp4")));
  } finally {
    instance.close();
    await once(instance, "close");
    await fs.rm(root, { recursive: true, force: true });
  }
});
