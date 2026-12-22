/**
 * Public URL helpers built from runtime environment configuration.
 */

function normalizeHost(value) {
  const host = String(value ?? "").trim().replace(/\/+$/, "");
  return host || "localhost";
}

function normalizePort(value, fallback = 3000) {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

export function getUploadUrl(env = process.env) {
  const host = normalizeHost(env.WATCH_PUBLIC_HOST);
  const port = normalizePort(env.WEB_PORT);
  return `http://${host}:${port}/upload`;
}
