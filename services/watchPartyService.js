/**
 * Singleton process manager for the Java watch-party worker (watchparty.jar).
 * Ensures at most one JVM runs at a time and exposes start/status/stop controls.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import { error as logError, log, warn } from "../utils/logger.js";

const STARTUP_TIMEOUT_MS = 15000;
const HEALTH_TIMEOUT_MS = 2000;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2000;
const SHUTDOWN_WAIT_MS = 3000;
const SIGTERM_WAIT_MS = 2000;
const SIGKILL_WAIT_MS = 1000;

let activeSession = null;
let starting = false;
let lifecycleQueue = Promise.resolve();

function runLifecycle(task) {
  const run = lifecycleQueue.then(task, task);
  lifecycleQueue = run.then(() => undefined, () => undefined);
  return run;
}

function parsePort(value, fallback, name) {
  const raw = value === undefined || value === null || String(value).trim() === ""
    ? String(fallback)
    : String(value).trim();
  const port = Number(raw);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a valid TCP port.`);
  }

  return port;
}

function getMediaDir() {
  return path.resolve(process.env.WATCH_MEDIA_DIR?.trim() || "/movies");
}

function getConfig() {
  const publicHost = (process.env.WATCH_PUBLIC_HOST || "").trim().replace(/\/+$/, "");
  const controlSecret = process.env.WATCH_CONTROL_SECRET || "";

  return {
    httpPort: parsePort(process.env.WATCH_HTTP_PORT, 8080, "WATCH_HTTP_PORT"),
    mediaPort: parsePort(process.env.WATCH_MEDIA_PORT, 8081, "WATCH_MEDIA_PORT"),
    jarPath: path.resolve(process.env.WATCH_JAR_PATH?.trim() || "/app/watchparty.jar"),
    mediaDir: getMediaDir(),
    publicHost,
    controlSecret,
  };
}

function createSanitizer(secrets) {
  const values = secrets
    .filter((value) => typeof value === "string" && value.length > 0)
    .flatMap((value) => {
      const encoded = encodeURIComponent(value);
      return encoded !== value ? [value, encoded] : [value];
    });

  return (text) => {
    let sanitized = String(text);
    for (const secret of values) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
    return sanitized;
  };
}

function attachLineStream(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      onLine(line);
    }
  });
  stream.on("end", () => {
    const line = buffer.replace(/\r$/, "");
    buffer = "";
    if (line.length > 0) onLine(line);
  });
}

function writeChildLine(streamName, line) {
  if (streamName === "stderr") {
    logError("WatchParty", `[watch-party] ${line}`);
  } else {
    log("WatchParty", `[watch-party] ${line}`);
  }
}

function isProcessAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function waitForExit(child, timeoutMs) {
  if (!isProcessAlive(child)) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

async function terminateChild(child) {
  if (!isProcessAlive(child)) return;

  try {
    child.kill("SIGTERM");
  } catch {
    // Process already exited.
  }

  if (await waitForExit(child, SIGTERM_WAIT_MS)) return;

  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }

  await waitForExit(child, SIGKILL_WAIT_MS);
}

function resolveMoviePath(movie, mediaDir) {
  if (
    typeof movie !== "string" ||
    movie.length === 0 ||
    movie === "." ||
    movie === ".." ||
    movie.includes("/") ||
    movie.includes("\\") ||
    movie.includes("\0") ||
    movie !== path.basename(movie)
  ) {
    return null;
  }

  const resolved = path.resolve(mediaDir, movie);
  if (path.dirname(resolved) !== mediaDir) return null;

  return resolved;
}

async function readMovies(mediaDir) {
  try {
    const entries = await fs.readdir(mediaDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".mp4"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
      warn("WatchParty", `[watch-party] Unable to read media directory (${err?.code || err?.message || "unknown error"}).`);
    }
    return [];
  }
}

/**
 * Lists regular .mp4 files in WATCH_MEDIA_DIR, sorted by filename.
 * Returns an empty array if the directory is missing or unreadable.
 */
export async function listMovies() {
  return readMovies(getMediaDir());
}

/**
 * Returns sanitized info about the active session, or null when idle.
 * Never exposes the admin token or control secret.
 */
export function getActiveSession() {
  const session = activeSession;
  if (!session) return null;

  return {
    movie: session.movie,
    adminId: session.adminId,
    startedAt: session.startedAt,
    joinUrl: session.joinUrl,
  };
}

/**
 * Returns the active room's admin URL. Intended for authenticated admin
 * surfaces only; never log or return this to public callers.
 */
export function getActiveAdminUrl() {
  return activeSession?.adminUrl || null;
}

async function validateStartRequest({ movie, adminId }) {
  const config = getConfig();

  if (!config.publicHost) {
    throw new Error("WATCH_PUBLIC_HOST is not configured.");
  }
  if (!config.controlSecret) {
    throw new Error("WATCH_CONTROL_SECRET is not configured.");
  }

  const normalizedAdminId = String(adminId ?? "").trim();
  if (!normalizedAdminId) {
    throw new Error("An admin user ID is required.");
  }

  const requestedMovie = typeof movie === "string" ? movie.trim() : "";
  if (!requestedMovie) {
    throw new Error("A movie filename is required.");
  }

  const moviePath = resolveMoviePath(requestedMovie, config.mediaDir);
  if (!moviePath) {
    throw new Error("Invalid movie filename.");
  }

  const jarStats = await fs.stat(config.jarPath).catch(() => null);
  if (!jarStats?.isFile()) {
    throw new Error("Watch party jar was not found at WATCH_JAR_PATH.");
  }

  const movies = await readMovies(config.mediaDir);
  if (!movies.includes(requestedMovie)) {
    throw new Error(`Movie not found: ${requestedMovie}`);
  }

  return { config, movie: requestedMovie, adminId: normalizedAdminId };
}

/**
 * Starts a single watch-party JVM for the requested movie.
 * Returns active room info if a room is already running or starting.
 */
async function startRoomInternal({ movie, adminId } = {}) {
  if (activeSession) {
    return {
      started: false,
      reason: "already_running",
      movie: activeSession.movie,
      adminId: activeSession.adminId,
      startedAt: activeSession.startedAt,
      joinUrl: activeSession.joinUrl,
    };
  }

  if (starting) {
    return { started: false, reason: "starting" };
  }

  starting = true;

  try {
    const { config, movie: requestedMovie, adminId: normalizedAdminId } = await validateStartRequest({
      movie,
      adminId,
    });

    const adminToken = randomBytes(24).toString("hex");
    const joinUrl = `http://${config.publicHost}:${config.httpPort}/`;
    const adminUrl = `http://${config.publicHost}:${config.httpPort}/?uid=${encodeURIComponent(normalizedAdminId)}&token=${encodeURIComponent(adminToken)}`;
    const startedAt = new Date().toISOString();

    const args = [
      "-Xmx256m",
      "-jar", config.jarPath,
      `--port=${config.httpPort}`,
      `--media-port=${config.mediaPort}`,
      `--media-dir=${config.mediaDir}`,
      `--movie=${requestedMovie}`,
      `--admin-id=${normalizedAdminId}`,
      `--admin-token=${adminToken}`,
      `--control-secret=${config.controlSecret}`,
    ];

    const sanitize = createSanitizer([adminToken, config.controlSecret]);
    const child = spawn("java", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stderrTail = [];

    let isReady = false;
    let hasExited = false;
    let spawnFailed = false;
    let resolveReady;
    let rejectReady;

    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const onLine = (streamName, rawLine) => {
      const line = sanitize(rawLine);

      if (line.length > 0) {
        writeChildLine(streamName, line);
        if (streamName === "stderr") {
          stderrTail.push(line);
          if (stderrTail.length > 10) stderrTail.shift();
        }
      }

      if (!isReady && line.includes("WATCH_PARTY_READY")) {
        isReady = true;
        resolveReady();
      }
    };

    attachLineStream(child.stdout, (line) => onLine("stdout", line));
    attachLineStream(child.stderr, (line) => onLine("stderr", line));

    child.once("error", (err) => {
      spawnFailed = true;
      const reason = err?.code || err?.message || "unknown error";

      if (!isReady) {
        rejectReady(new Error(`Failed to start watch party process: ${reason}`));
        return;
      }

      if (activeSession?.process === child) {
        activeSession = null;
        logError("WatchParty", `[watch-party] Process error: ${reason}`);
      }
    });

    child.once("exit", (code, signal) => {
      hasExited = true;

      if (!isReady) {
        const tail = stderrTail.slice(-5).join(" | ");
        rejectReady(
          new Error(
            `Watch party exited before it became ready (code=${code ?? "null"}, signal=${signal ?? "null"}).${tail ? ` Recent output: ${tail}` : ""}`,
          ),
        );
        return;
      }

      if (activeSession?.process === child) {
        activeSession = null;
        warn(
          "WatchParty",
          `[watch-party] Process stopped (code=${code ?? "null"}, signal=${signal ?? "null"}). Active room cleared.`,
        );
      }
    });

    const startupTimer = setTimeout(() => {
      rejectReady(new Error(`Watch party did not become ready within ${STARTUP_TIMEOUT_MS / 1000} seconds.`));
    }, STARTUP_TIMEOUT_MS);

    try {
      await readyPromise;
      if (hasExited || spawnFailed || !isProcessAlive(child)) {
        throw new Error("Watch party process exited during startup.");
      }
    } catch (err) {
      clearTimeout(startupTimer);
      await terminateChild(child);
      throw err;
    }

    clearTimeout(startupTimer);

    activeSession = {
      process: child,
      movie: requestedMovie,
      adminId: normalizedAdminId,
      startedAt,
      joinUrl,
      adminUrl,
    };

    log("WatchParty", `[watch-party] Started room for "${requestedMovie}" (pid ${child.pid}).`);

    return {
      started: true,
      movie: requestedMovie,
      adminId: normalizedAdminId,
      startedAt,
      joinUrl,
      adminUrl,
    };
  } finally {
    starting = false;
  }
}

/**
 * Returns room status and health/uptime from the worker when active.
 */
export async function getStatus() {
  const session = activeSession;
  if (!session) return { running: false };

  let healthy = false;
  let uptimeSec = Math.max(0, Math.floor((Date.now() - Date.parse(session.startedAt)) / 1000));

  let config = null;
  try {
    config = getConfig();
  } catch {
    config = null;
  }

  if (config?.controlSecret) {
    try {
      const res = await axios.get(`http://127.0.0.1:${config.httpPort}/internal/health`, {
        headers: { "X-Control-Secret": config.controlSecret },
        timeout: HEALTH_TIMEOUT_MS,
        proxy: false,
      });

      healthy = res.status >= 200 && res.status < 300;

      if (healthy && res.data && typeof res.data === "object") {
        const candidates = [
          res.data.uptimeSec,
          res.data.uptime_sec,
          res.data.uptimeSeconds,
          res.data.uptime,
        ];
        const reportedUptime = candidates.find((value) => Number.isFinite(Number(value)));
        if (reportedUptime !== undefined) {
          uptimeSec = Math.max(0, Math.floor(Number(reportedUptime)));
        }
      }
    } catch {
      healthy = false;
    }
  }

  return {
    running: true,
    movie: session.movie,
    adminId: session.adminId,
    startedAt: session.startedAt,
    joinUrl: session.joinUrl,
    healthy,
    uptimeSec,
  };
}

/**
 * Gracefully stops the active watch-party worker, escalating from the control
 * endpoint to SIGTERM and finally SIGKILL.
 */
async function stopRoomInternal() {
  const session = activeSession;
  if (!session) return { stopped: false, reason: "not_running" };

  const { process: child, movie } = session;
  log("WatchParty", `[watch-party] Stopping room for "${movie}"...`);

  let config = null;
  try {
    config = getConfig();
  } catch {
    config = null;
  }

  if (config?.controlSecret) {
    try {
      await axios.post(`http://127.0.0.1:${config.httpPort}/internal/shutdown`, null, {
        headers: { "X-Control-Secret": config.controlSecret },
        timeout: SHUTDOWN_REQUEST_TIMEOUT_MS,
        proxy: false,
      });
    } catch (err) {
      const reason = err?.code || err?.response?.status || "request failed";
      warn("WatchParty", `[watch-party] Graceful shutdown request failed (${reason}); escalating if needed.`);
    }
  }

  if (!(await waitForExit(child, SHUTDOWN_WAIT_MS))) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }

    if (!(await waitForExit(child, SIGTERM_WAIT_MS))) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      await waitForExit(child, SIGKILL_WAIT_MS);
    }
  }

  if (activeSession === session) {
    activeSession = null;
  }

  return { stopped: true, movie };
}

async function replaceRoomInternal({ movie, adminId } = {}) {
  const active = activeSession;
  if (!active) {
    return { started: false, replaced: false, reason: "not_running" };
  }

  const targetMovie = movie === undefined ? active.movie : movie;
  const targetAdminId = adminId === undefined ? active.adminId : adminId;

  // Validate the new target before stopping the running room.
  await validateStartRequest({ movie: targetMovie, adminId: targetAdminId });

  const stopped = await stopRoomInternal();
  if (!stopped.stopped) {
    return { started: false, replaced: false, reason: stopped.reason };
  }

  const started = await startRoomInternal({ movie: targetMovie, adminId: targetAdminId });
  return { ...started, replaced: true };
}

export function startRoom(options) {
  return runLifecycle(() => startRoomInternal(options));
}

export function stopRoom() {
  return runLifecycle(() => stopRoomInternal());
}

/**
 * Restarts the active room with a different movie and/or admin.
 * Returns { started: false, reason: "not_running" } when idle.
 */
export function replaceRoom(options) {
  return runLifecycle(() => replaceRoomInternal(options));
}
