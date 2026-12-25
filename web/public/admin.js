const storagePanel = document.getElementById("storage-panel");
const partyPanel = document.getElementById("party-panel");
const moviesPanel = document.getElementById("movies-panel");
const queuePanel = document.getElementById("queue-panel");
const rateLimitsPanel = document.getElementById("rate-limits-panel");
const activeUploadsPanel = document.getElementById("active-uploads-panel");
const alertEl = document.getElementById("admin-alert");
const refreshButton = document.getElementById("refresh-button");
const logoutButton = document.getElementById("logout-button");

let state = null;
let alertTimer = null;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes) {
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

function formatDate(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function formatRetry(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  if (value >= 3600) return `${Math.ceil(value / 3600)}h`;
  if (value >= 60) return `${Math.ceil(value / 60)}m`;
  return `${value}s`;
}

function showAlert(message, type = "error") {
  alertEl.textContent = message;
  alertEl.className = `alert ${type}`;
  alertEl.hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => {
    alertEl.hidden = true;
  }, 7000);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
  });

  if (response.status === 401) {
    window.location.href = "/admin/login";
    throw new Error("Authentication required.");
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || data.message || `Request failed (${response.status}).`);
  }
  return data;
}

async function postAction(path, body = {}) {
  return api(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": state?.csrfToken || "",
    },
    body: JSON.stringify(body),
  });
}

function renderStorage() {
  const storage = state.storage;
  if (!storage) {
    storagePanel.innerHTML = '<span class="empty">Storage information unavailable.</span>';
    return;
  }

  storagePanel.innerHTML = `
    <dl class="kv">
      <dt>Disk free</dt><dd>${escapeHtml(formatBytes(storage.freeBytes))}</dd>
      <dt>Upload directory used</dt><dd>${escapeHtml(formatBytes(storage.uploadDirUsedBytes))}</dd>
      <dt>Upload cap</dt><dd>${escapeHtml(formatBytes(storage.uploadDirLimitBytes))}</dd>
      <dt>Safety margin</dt><dd>${escapeHtml(formatBytes(storage.safetyMarginBytes))}</dd>
      <dt>Available for uploads</dt><dd>${escapeHtml(formatBytes(storage.usableBytes))}</dd>
      <dt>Total</dt><dd>${escapeHtml(formatBytes(storage.totalBytes))}</dd>
    </dl>
    <p class="muted small">
      Up to 3 MP4 files per upload, each between ${escapeHtml(formatBytes(state.limits.minBytes))} and ${escapeHtml(formatBytes(state.limits.maxBytes))}.
    </p>
  `;
}

function renderParty() {
  const previousAdmin = document.getElementById("change-admin-input")?.value ?? "";
  const previousMovie = document.getElementById("change-movie-select")?.value ?? "";
  const status = state.status;

  if (!status?.running) {
    partyPanel.innerHTML = '<p class="empty">No watch party is running.</p>';
    return;
  }

  const movieOptions = state.movies.map((movie) => {
    const selected = movie.name === (previousMovie || status.movie) ? " selected" : "";
    return `<option value="${escapeHtml(movie.name)}"${selected}>${escapeHtml(movie.name)}</option>`;
  }).join("");

  partyPanel.innerHTML = `
    <dl class="kv">
      <dt>Movie</dt><dd><code>${escapeHtml(status.movie)}</code></dd>
      <dt>Admin ID</dt><dd><code>${escapeHtml(status.adminId)}</code></dd>
      <dt>Uptime</dt><dd>${escapeHtml(formatDuration(status.uptimeSec))}</dd>
      <dt>Worker health</dt>
      <dd><span class="badge ${status.healthy ? "live" : "rejected"}">${status.healthy ? "healthy" : "unreachable"}</span></dd>
      <dt>Join URL</dt><dd><a href="${escapeHtml(status.joinUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(status.joinUrl)}</a></dd>
      <dt>Admin URL</dt><dd><code>${escapeHtml(status.adminUrl || "unavailable")}</code></dd>
    </dl>
    <div class="admin-actions">
      <div class="button-row">
        <button class="button danger" type="button" data-action="stop-party">Stop party</button>
      </div>
      <form id="change-admin-form" class="inline-form">
        <input id="change-admin-input" type="text" inputmode="numeric" placeholder="New Fluxer user ID" value="${escapeHtml(previousAdmin)}" aria-label="New admin user ID">
        <button class="button" type="submit">Change admin</button>
      </form>
      <form id="change-movie-form" class="inline-form">
        <select id="change-movie-select" aria-label="New movie">${movieOptions}</select>
        <button class="button" type="submit">Change movie</button>
      </form>
      <p class="muted small">Changing the admin or movie restarts the Java worker and generates a new admin link.</p>
    </div>
  `;
}

function renderMovies() {
  if (!state.movies.length) {
    moviesPanel.innerHTML = '<p class="empty">No movies are available in /movies.</p>';
    return;
  }

  const rows = state.movies.map((movie) => `
    <tr>
      <td><code>${escapeHtml(movie.name)}</code> ${movie.active ? '<span class="badge live">playing</span>' : ""}</td>
      <td>${escapeHtml(formatBytes(movie.size))}</td>
      <td>${escapeHtml(formatDate(movie.modifiedAt))}</td>
      <td>
        <div class="button-row">
          <button class="button small" type="button" data-action="rename-movie"
            data-movie="${escapeHtml(movie.name)}" ${movie.active ? "disabled" : ""}>Rename</button>
          <button class="button small danger-outline" type="button" data-action="delete-movie"
            data-movie="${escapeHtml(movie.name)}" ${movie.active ? "disabled" : ""}>Delete</button>
        </div>
      </td>
    </tr>
  `).join("");

  moviesPanel.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Movie</th><th>Size</th><th>Modified</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderQueue() {
  if (!state.queue.length) {
    queuePanel.innerHTML = '<p class="empty">The validation queue is empty.</p>';
    return;
  }

  const rows = state.queue.map((upload) => {
    const id = escapeHtml(upload.id);
    const pending = upload.status === "pending";
    const actions = pending
      ? `
        <div class="button-row">
          <a class="button small" href="/admin/api/uploads/${encodeURIComponent(upload.id)}/download">Download</a>
          <button class="button small" type="button" data-action="approve-upload" data-upload-id="${id}">Approve</button>
          <button class="button small danger-outline" type="button" data-action="reject-upload" data-upload-id="${id}">Reject</button>
        </div>
      `
      : `<span class="muted small">${escapeHtml(upload.reviewedAt ? formatDate(upload.reviewedAt) : "—")}</span>`;

    return `
      <tr>
        <td><span class="badge ${escapeHtml(upload.status)}">${escapeHtml(upload.status)}</span></td>
        <td>
          <code>${escapeHtml(upload.originalName)}</code>
          ${upload.approvedName ? `<div class="muted small">Approved as <code>${escapeHtml(upload.approvedName)}</code></div>` : ""}
        </td>
        <td>${escapeHtml(formatBytes(upload.size))}</td>
        <td class="small">
          <div class="mono">${escapeHtml(String(upload.deviceId || "").slice(0, 12))}…</div>
          <div class="muted">${escapeHtml(upload.maskedIp || "unknown IP")}</div>
        </td>
        <td>${escapeHtml(formatDate(upload.uploadedAt))}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join("");

  queuePanel.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Status</th><th>File</th><th>Size</th><th>Uploader</th><th>Uploaded</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderRateLimits() {
  if (!state.rateLimits.length) {
    rateLimitsPanel.innerHTML = '<p class="empty">No devices or IPs are currently rate-limited.</p>';
    return;
  }

  const rows = state.rateLimits.map((entry) => {
    const entryId = escapeHtml(entry.id);
    const status = entry.bypass
      ? '<span class="badge live">unlimited</span>'
      : entry.limited
        ? `<span class="badge rejected">limited · ${escapeHtml(formatRetry(entry.retryAfterSec))}</span>`
        : '<span class="badge">ok</span>';

    const actions = entry.bypass
      ? `<button class="button small" type="button" data-action="rate-limit" data-rate-action="restore"
           data-kind="${escapeHtml(entry.kind)}" data-entry-id="${entryId}">Restore limits</button>`
      : `
        <div class="button-row">
          <button class="button small" type="button" data-action="rate-limit" data-rate-action="reset"
            data-kind="${escapeHtml(entry.kind)}" data-entry-id="${entryId}">Reset counters</button>
          <button class="button small" type="button" data-action="rate-limit" data-rate-action="unlimit"
            data-kind="${escapeHtml(entry.kind)}" data-entry-id="${entryId}">Unlimit</button>
        </div>
      `;

    return `
      <tr>
        <td><span class="badge">${escapeHtml(entry.kind)}</span></td>
        <td>
          <div class="mono">${escapeHtml(entry.label)}</div>
          ${entry.kind === "device" && entry.maskedIp ? `<div class="muted small">${escapeHtml(entry.maskedIp)}</div>` : ""}
        </td>
        <td>${escapeHtml(entry.uploads)} / ${escapeHtml(entry.uploadLimit)} uploads</td>
        <td>${escapeHtml(entry.attempts)} / ${escapeHtml(entry.attemptLimit)} attempts</td>
        <td>${status}</td>
        <td>${actions}</td>
      </tr>
    `;
  }).join("");

  rateLimitsPanel.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Type</th><th>Device / IP</th><th>Uploads</th><th>Attempts</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderActiveUploads() {
  if (!state.activeUploads.length) {
    activeUploadsPanel.innerHTML = '<p class="empty">No uploads are currently in progress.</p>';
    return;
  }

  const rows = state.activeUploads.map((upload) => {
    const startedAt = new Date(upload.startedAt).toISOString();
    const deviceId = `${String(upload.deviceId || "").slice(0, 12)}…`;
    return `
      <div class="active-upload-row">
        <div class="active-upload-main">
          <code class="active-upload-file">${escapeHtml(upload.originalName || "waiting for file")}</code>
          <div class="active-upload-meta muted small">
            Device ${escapeHtml(deviceId)} · Upload ${escapeHtml(String(upload.id).slice(-12))}
          </div>
        </div>
        <div class="active-upload-stats">
          <span>${escapeHtml(formatBytes(upload.bytes))} received</span>
          <span class="muted small">Started ${escapeHtml(formatDate(startedAt))}</span>
        </div>
      </div>
    `;
  }).join("");

  activeUploadsPanel.innerHTML = `<div class="active-uploads-list">${rows}</div>`;
}

function render() {
  if (!state) return;
  renderStorage();
  renderParty();
  renderMovies();
  renderQueue();
  renderRateLimits();
  renderActiveUploads();
}

async function refresh({ silent = false } = {}) {
  try {
    state = await api("/admin/api/state");
    render();
  } catch (err) {
    if (!silent) showAlert(err.message || "Could not refresh admin state.");
  }
}

async function runAction(successMessage, action) {
  try {
    await action();
    await refresh({ silent: true });
    showAlert(successMessage, "success");
  } catch (err) {
    showAlert(err.message || "Action failed.", "error");
  }
}

partyPanel.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action='stop-party']");
  if (!button) return;
  if (!window.confirm("Stop the current watch party?")) return;
  runAction("Watch party stopped.", () => postAction("/admin/api/party/stop"));
});

partyPanel.addEventListener("submit", (event) => {
  event.preventDefault();

  if (event.target.id === "change-admin-form") {
    const adminId = document.getElementById("change-admin-input")?.value.trim() || "";
    if (!adminId) {
      showAlert("Enter a Fluxer user ID first.");
      return;
    }
    if (!window.confirm(`Restart the watch party with admin ID ${adminId}?`)) return;
    runAction("Watch party restarted with the new admin.", () =>
      postAction("/admin/api/party/change-admin", { adminId }));
    return;
  }

  if (event.target.id === "change-movie-form") {
    const movie = document.getElementById("change-movie-select")?.value || "";
    if (!movie) {
      showAlert("Choose a movie first.");
      return;
    }
    if (!window.confirm(`Restart the watch party with "${movie}"?`)) return;
    runAction("Watch party restarted with the new movie.", () =>
      postAction("/admin/api/party/change-movie", { movie }));
  }
});

moviesPanel.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const movie = button.dataset.movie;
  if (!movie) return;

  if (button.dataset.action === "rename-movie") {
    const newName = window.prompt("New filename (must end in .mp4):", movie)?.trim();
    if (!newName || newName === movie) return;
    runAction(`Renamed "${movie}" to "${newName}".`, () =>
      postAction("/admin/api/movies/rename", { movie, newName }));
  } else if (button.dataset.action === "delete-movie") {
    if (!window.confirm(`Permanently delete "${movie}" from /movies?`)) return;
    runAction(`Deleted "${movie}".`, () => postAction("/admin/api/movies/delete", { movie }));
  }
});

queuePanel.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const id = button.dataset.uploadId;
  if (!id) return;

  if (button.dataset.action === "approve-upload") {
    if (!window.confirm("Approve this upload and add it to /movies?")) return;
    runAction("Upload approved and added to the movie library.", () =>
      postAction(`/admin/api/uploads/${encodeURIComponent(id)}/approve`));
  } else if (button.dataset.action === "reject-upload") {
    if (!window.confirm("Reject this upload and delete the pending file?")) return;
    runAction("Upload rejected and deleted.", () =>
      postAction(`/admin/api/uploads/${encodeURIComponent(id)}/reject`));
  }
});

rateLimitsPanel.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action='rate-limit']");
  if (!button) return;
  const { kind, entryId, rateAction } = button.dataset;
  if (!kind || !entryId || !rateAction) return;

  const labels = {
    reset: "Rate-limit counters reset.",
    unlimit: "Entry marked as unlimited.",
    restore: "Rate limits restored for this entry.",
  };

  runAction(labels[rateAction] || "Rate limit updated.", () =>
    postAction(`/admin/api/rate-limits/${encodeURIComponent(kind)}/${encodeURIComponent(entryId)}`, {
      action: rateAction,
    }));
});

refreshButton.addEventListener("click", () => refresh());
logoutButton.addEventListener("click", async () => {
  try {
    await postAction("/admin/logout");
  } catch {
    // Redirect to login even if logout request failed.
  }
  window.location.href = "/admin/login";
});

refresh();
setInterval(() => {
  if (document.hidden) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === "INPUT" || activeTag === "SELECT" || activeTag === "TEXTAREA") return;
  refresh({ silent: true });
}, 5000);
