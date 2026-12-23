/**
 * Singleton process manager for the Java watch-party worker (watchparty.jar).
 * Ensures at most one JVM runs at a time and exposes start/status/stop controls.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";
import { error as logError, log, warn } from "../utils/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_JAR_PATH = path.resolve(__dirname, "../lib/watchparty.jar");

const STARTUP_TIMEOUT_MS = 15000;
const HEALTH_TIMEOUT_MS = 2000;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 2000;
const SHUTDOWN_WAIT_MS = 3000;
const SIGTERM_WAIT_MS = 2000;
const SIGKILL_WAIT_MS = 1000;
const DEFAULT_WATCH_EMPTY_EXIT_MS = 30000;
const DEFAULT_WATCH_IDLE_TIMEOUT_MS = 45000;
const IDLE_SIGTERM_WAIT_MS = 10000;
const IDLE_POLL_INTERVAL_MS = 5000;

let activeSession = null;
let activeChild = null;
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
  const jarOverride = process.env.WATCH_JAR_PATH?.trim();

  return {
    httpPort: parsePort(process.env.WATCH_HTTP_PORT, 8080, "WATCH_HTTP_PORT"),
    mediaPort: parsePort(process.env.WATCH_MEDIA_PORT, 8081, "WATCH_MEDIA_PORT"),
    jarPath: jarOverride ? path.resolve(jarOverride) : DEFAULT_JAR_PATH,
    mediaDir: getMediaDir(),
    publicHost,
    controlSecret,
  };
}

function getWatchEmptyExitMs() {
  const raw = process.env.WATCH_EMPTY_EXIT_MS?.trim();
  if (!raw) return String(DEFAULT_WATCH_EMPTY_EXIT_MS);
  return raw;
}

function getWatchIdleTimeoutMs() {
  const raw = process.env.WATCH_IDLE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_WATCH_IDLE_TIMEOUT_MS;

  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_WATCH_IDLE_TIMEOUT_MS;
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
  if (!child) return false;
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Returns true while a watchparty.jar process is alive (including startup).
 * Used to pause CPU/bandwidth-heavy commands during watch parties.
 */
export function isWatchPartyActive() {
  return isProcessAlive(activeChild);
}

function attachStdioErrorHandlers(child) {
  for (const streamName of ["stdin", "stdout", "stderr"]) {
    const stream = child[streamName];
    if (!stream || typeof stream.on !== "function") continue;

    stream.on("error", (err) => {
      if (err?.code === "EPIPE") {
        warn("WatchParty", `[watch-party] Ignored EPIPE on ${streamName} pipe.`);
        return;
      }
      logError(
        "WatchParty",
        `[watch-party] ${streamName} stream error: ${err?.code || err?.message || "unknown error"}`,
      );
    });
  }
}

function safeWriteChildStdin(child, data) {
  if (!child.killed && child.stdin && child.stdin.writable) {
    child.stdin.write(data);
    return true;
  }
  return false;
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

  const jarStats = await fs.stat(config.jarPath).catch((err) => {
    if (err?.code === "ENOENT") {
      throw new Error(`Watch party jar was not found at ${config.jarPath}.`);
    }
    throw new Error(`Unable to access watch party jar at ${config.jarPath}: ${err?.message || "unknown error"}.`);
  });
  if (!jarStats.isFile()) {
    const kind = jarStats.isDirectory() ? "a directory" : "not a regular file";
    throw new Error(`Watch party jar path ${config.jarPath} must point to a file (found ${kind}).`);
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

    const jvmArgs = [
      "-Xms64m",
      "-Xmx224m",
      "-XX:+UseSerialGC",
      "-XX:MaxMetaspaceSize=96m",
      "-XX:+ExitOnOutOfMemoryError",
      "-jar",
      config.jarPath,
    ];
    const args = [
      ...jvmArgs,
      `--port=${config.httpPort}`,
      `--media-port=${config.mediaPort}`,
      `--media-dir=${config.mediaDir}`,
      `--movie=${requestedMovie}`,
      `--admin-id=${normalizedAdminId}`,
      `--admin-token=${adminToken}`,
      `--control-secret=${config.controlSecret}`,
    ];

    const sanitize = createSanitizer([adminToken, config.controlSecret]);
    const child = spawn("java", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WATCH_EMPTY_EXIT_MS: getWatchEmptyExitMs(),
      },
    });
    activeChild = child;
    attachStdioErrorHandlers(child);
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

    const clearSessionForChild = () => {
      if (activeChild === child) activeChild = null;

      const session = activeSession;
      if (session?.process === child) {
        stopIdleReaper(session);
        activeSession = null;
        return session;
      }
      return null;
    };

    child.on("error", (err) => {
      const reason = err?.code || err?.message || "unknown error";

      if (err?.code === "EPIPE") {
        warn("WatchParty", `[watch-party] Ignored EPIPE on child process.`);
        return;
      }

      spawnFailed = true;

      if (!isReady) {
        rejectReady(new Error(`Failed to start watch party process: ${reason}`));
        return;
      }

      const cleared = clearSessionForChild();
      if (cleared) {
        logError("WatchParty", `[watch-party] Process error: ${reason}`);
      }
    });

    child.once("exit", (code, signal) => {
      hasExited = true;

      if (!isReady) {
        if (activeChild === child) activeChild = null;
        const tail = stderrTail.slice(-5).join(" | ");
        rejectReady(
          new Error(
            `Watch party exited before it became ready (code=${code ?? "null"}, signal=${signal ?? "null"}).${tail ? ` Recent output: ${tail}` : ""}`,
          ),
        );
        return;
      }

      const cleared = clearSessionForChild();
      if (cleared) {
        if (code === 0 && !signal) {
          log("WatchParty", `[watch-party] Process exited cleanly (code=0). Active room cleared.`);
        } else {
          warn(
            "WatchParty",
            `[watch-party] Process stopped (code=${code ?? "null"}, signal=${signal ?? "null"}). Active room cleared.`,
          );
        }
      }
    });

    child.once("close", () => {
      clearSessionForChild();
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
      if (activeChild === child) activeChild = null;
      throw err;
    }

    clearTimeout(startupTimer);

    const session = {
      process: child,
      movie: requestedMovie,
      adminId: normalizedAdminId,
      startedAt,
      joinUrl,
      adminUrl,
      idleReaper: null,
    };
    activeSession = session;
    startIdleReaper(session, config);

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

function stopIdleReaper(session) {
  if (session?.idleReaper) {
    clearInterval(session.idleReaper);
    session.idleReaper = null;
  }
}

function startIdleReaper(session, config) {
  stopIdleReaper(session);
  const child = session.process;
  let emptySince = null;
  let terminating = false;

  const monitor = setInterval(async () => {
    if (terminating || activeSession !== session || !isProcessAlive(child)) {
      stopIdleReaper(session);
      return;
    }

    let viewers;
    try {
      const res = await axios.get(`http://127.0.0.1:${config.httpPort}/internal/health`, {
        headers: { "X-Control-Secret": config.controlSecret },
        timeout: HEALTH_TIMEOUT_MS,
        proxy: false,
      });
      if (res.data && typeof res.data === "object" && Number.isFinite(Number(res.data.viewers))) {
        viewers = Number(res.data.viewers);
      }
    } catch {
      // If health cannot be read, do not terminate a room that may still be in use.
      return;
    }

    if (viewers === undefined) return;

    if (viewers > 0) {
      emptySince = null;
      return;
    }

    if (emptySince === null) {
      emptySince = Date.now();
      return;
    }

    const idleTimeoutMs = getWatchIdleTimeoutMs();
    if (Date.now() - emptySince < idleTimeoutMs) return;

    terminating = true;
    stopIdleReaper(session);

    if (!isProcessAlive(child)) return;

    warn(
      "WatchParty",
      `[watch-party] Room stayed empty for ${idleTimeoutMs}ms without self-exiting; sending SIGTERM to pid ${child.pid}.`,
    );

    try {
      child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }

    if (await waitForExit(child, IDLE_SIGTERM_WAIT_MS)) return;

    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }

    warn("WatchParty", `[watch-party] Sent SIGKILL to idle pid ${child.pid} after ${IDLE_SIGTERM_WAIT_MS}ms.`);
    await waitForExit(child, SIGKILL_WAIT_MS);
  }, IDLE_POLL_INTERVAL_MS);

  monitor.unref?.();
  session.idleReaper = monitor;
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
    stopIdleReaper(session);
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
