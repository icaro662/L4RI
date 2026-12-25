const form = document.getElementById("upload-form");
const fileInput = document.getElementById("file-input");
const dropZone = document.getElementById("drop-zone");
const fileInfo = document.getElementById("file-info");
const progress = document.getElementById("upload-progress");
const statusEl = document.getElementById("upload-status");
const uploadButton = document.getElementById("upload-button");
const infoWrap = document.getElementById("info-wrap");
const infoButton = document.getElementById("info-button");
const infoMinSize = document.getElementById("info-min-size");
const infoMaxSize = document.getElementById("info-max-size");

const DEFAULT_MIN_LABEL = "350 MB";
const DEFAULT_MAX_LABEL = "3 GB";
const DEFAULT_MAX_FILES = 3;

let limits = null;
let rateLimit = { allowed: true, retryAfterSec: 0 };
let uploading = false;

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Math.max(0, value);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const formatted = Number.isInteger(size) ? size.toFixed(0) : size.toFixed(1);
  return `${formatted} ${units[unit]}`;
}

function formatWait(seconds) {
  const minutes = Math.max(1, Math.ceil((Number(seconds) || 0) / 60));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minuto" : "minutos"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} ${hours === 1 ? "hora" : "horas"}`;
}

function maxFilesLabel() {
  return limits?.maxFiles || DEFAULT_MAX_FILES;
}

function minSizeLabel() {
  return limits ? formatBytes(limits.minBytes) : DEFAULT_MIN_LABEL;
}

function maxSizeLabel() {
  return limits ? formatBytes(limits.maxBytes) : DEFAULT_MAX_LABEL;
}

function storageErrorLabel() {
  const storage = limits?.storage;
  const limit = storage?.uploadDirLimitBytes ?? limits?.reserveBytes;
  const margin = storage?.safetyMarginBytes ?? limits?.safetyMarginBytes;
  const parts = [];
  if (limit !== undefined) parts.push(`limite de ${formatBytes(limit)} para a pasta de uploads`);
  if (margin !== undefined) parts.push(`margem de segurança de ${formatBytes(margin)} no host`);
  return parts.length ? ` O envio precisa respeitar o ${parts.join(" e a ")}.` : "";
}

function setStatus(message, type = "info") {
  statusEl.hidden = !message;
  statusEl.textContent = message || "";
  statusEl.className = message ? `status ${type}` : "status";
  statusEl.setAttribute("role", type === "error" ? "alert" : "status");
}

function selectedFiles() {
  return Array.from(fileInput.files || []);
}

function updateButtonState() {
  uploadButton.disabled = uploading || !rateLimit.allowed || selectedFiles().length === 0;
}

function updateTooltipLimits() {
  if (!limits) return;
  infoMinSize.textContent = formatBytes(limits.minBytes);
  infoMaxSize.textContent = formatBytes(limits.maxBytes);
}

function renderLimits() {
  if (!limits) return;
  updateTooltipLimits();

  if (!rateLimit.allowed && statusEl.hidden) {
    setStatus(
      `Limite de envios atingido para este IP. Tente novamente em ${formatWait(rateLimit.retryAfterSec)}.`,
      "error",
    );
  }
  updateButtonState();
}

function clearStatus() {
  setStatus("");
  if (!rateLimit.allowed) renderLimits();
}

async function loadStatus() {
  try {
    const response = await fetch("/api/upload/status", { credentials: "same-origin" });
    if (!response.ok) throw new Error("status request failed");
    limits = await response.json();
    rateLimit = limits.rateLimit || { allowed: true, retryAfterSec: 0 };
    renderLimits();
  } catch {
    if (statusEl.hidden) {
      setStatus(
        "Não foi possível carregar os limites de envio. Recarregue a página se o problema continuar.",
        "error",
      );
    }
  }
}

function updateFileInfo() {
  const files = selectedFiles();
  if (files.length === 0) {
    fileInfo.textContent = "Nenhum arquivo selecionado.";
    updateButtonState();
    return;
  }

  const header = `${files.length} de ${maxFilesLabel()} arquivo(s) selecionado(s):`;
  fileInfo.textContent = [header, ...files.map((file) => `• ${file.name} · ${formatBytes(file.size)}`)].join("\n");
  updateButtonState();
}

function validateFile(file) {
  if (!file) return "Escolha um arquivo MP4 antes de enviar.";
  if (!file.name.toLowerCase().endsWith(".mp4")) {
    return `Arquivo "${file.name}": apenas arquivos .mp4 são aceitos.`;
  }
  if (limits) {
    if (file.size < limits.minBytes) {
      return `Arquivo "${file.name}" muito pequeno: o tamanho mínimo por arquivo é ${formatBytes(limits.minBytes)}.`;
    }
    if (file.size > limits.maxBytes) {
      return `Arquivo "${file.name}" muito grande: o tamanho máximo por arquivo é ${formatBytes(limits.maxBytes)}.`;
    }
    if (!rateLimit.allowed) {
      return `Limite de envios atingido. Tente novamente em ${formatWait(rateLimit.retryAfterSec)}.`;
    }
  }
  return null;
}

function validateFiles(files) {
  if (!files.length) return "Escolha pelo menos um arquivo MP4 antes de enviar.";
  if (files.length > maxFilesLabel()) {
    return `Envie no máximo ${maxFilesLabel()} arquivos MP4 por vez.`;
  }
  for (const file of files) {
    const error = validateFile(file);
    if (error) return error;
  }
  return null;
}

function responseFilePrefix(body) {
  const message = typeof body?.message === "string" ? body.message : "";
  const match = message.match(/^(.+?\.mp4):\s/i);
  return match ? `Arquivo "${match[1]}": ` : "";
}

function errorMessageForResponse(status, body) {
  const code = typeof body.code === "string" ? body.code : "";
  const prefix = responseFilePrefix(body);

  switch (code) {
    case "MISSING_FILE":
      return "Escolha pelo menos um arquivo MP4 antes de enviar.";
    case "INVALID_FILE_TYPE":
      return `${prefix}Formato inválido: apenas arquivos .mp4 são aceitos.`;
    case "INVALID_MIME_TYPE":
      return `${prefix}Tipo de arquivo inválido: envie um vídeo MP4.`;
    case "INVALID_MP4":
      return `${prefix}O arquivo não parece ser um MP4 válido (assinatura MP4 ausente ou inválida).`;
    case "FILE_TOO_SMALL":
      return `${prefix}Arquivo muito pequeno: o tamanho mínimo por arquivo é ${minSizeLabel()}.`;
    case "FILE_TOO_LARGE":
      return `${prefix}Arquivo muito grande: o tamanho máximo por arquivo é ${maxSizeLabel()}.`;
    case "INSUFFICIENT_STORAGE":
      return `Não há espaço suficiente no servidor para este envio.${storageErrorLabel()}`;
    case "RATE_LIMITED": {
      const retryAfter = body.retryAfterSec || rateLimit.retryAfterSec;
      const wait = retryAfter
        ? ` Tente novamente em ${formatWait(retryAfter)}.`
        : " Tente novamente mais tarde.";
      return `Limite de envios atingido.${wait}`;
    }
    case "UPLOAD_IN_PROGRESS":
      return "Já existe um envio em andamento. Aguarde ele terminar e tente novamente.";
    case "UPLOAD_ABORTED":
      return "O envio foi interrompido antes de terminar. Tente novamente.";
    case "WRITE_FAILED":
      return `${prefix}O servidor não conseguiu salvar o arquivo. Tente novamente.`;
    case "INVALID_CONTENT_TYPE":
    case "INVALID_MULTIPART":
    case "INVALID_FILE_FIELD":
    case "LENGTH_REQUIRED":
      return "O envio não foi reconhecido pelo servidor. Recarregue a página e tente novamente.";
    case "TOO_MANY_FILES":
      return `Envie no máximo ${maxFilesLabel()} arquivos MP4 por vez.`;
    case "INTERNAL_ERROR":
      return `Erro interno do servidor (HTTP ${status}). Tente novamente em instantes.`;
    default:
      if (status === 429) {
        return `Limite de envios atingido. Tente novamente em ${formatWait(body.retryAfterSec || 60)}.`;
      }
      if (status === 413) {
        return `Arquivo fora dos limites permitidos (${minSizeLabel()} a ${maxSizeLabel()} por arquivo).`;
      }
      if (status === 507) {
        return "Não há espaço suficiente no servidor para este envio no momento.";
      }
      return `O envio falhou (HTTP ${status}${code ? `, ${code}` : ""}). Tente novamente.`;
  }
}

infoButton.addEventListener("click", (event) => {
  event.stopPropagation();
  const open = !infoWrap.classList.contains("open");
  infoWrap.classList.toggle("open", open);
  infoButton.setAttribute("aria-expanded", String(open));
  if (!open) infoButton.blur();
});

document.addEventListener("click", (event) => {
  if (!infoWrap.contains(event.target)) {
    infoWrap.classList.remove("open");
    infoButton.setAttribute("aria-expanded", "false");
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && infoWrap.classList.contains("open")) {
    infoWrap.classList.remove("open");
    infoButton.setAttribute("aria-expanded", "false");
    infoButton.blur();
  }
});

fileInput.addEventListener("change", () => {
  const files = selectedFiles();
  if (files.length > maxFilesLabel()) {
    fileInput.value = "";
    updateFileInfo();
    setStatus(`Envie no máximo ${maxFilesLabel()} arquivos MP4 por vez.`, "error");
    return;
  }
  updateFileInfo();
  clearStatus();
});

for (const eventName of ["dragenter", "dragover"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add("dragover");
  });
}

for (const eventName of ["dragleave", "drop"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove("dragover");
  });
}

dropZone.addEventListener("drop", (event) => {
  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return;
  if (files.length > maxFilesLabel()) {
    setStatus(`Envie no máximo ${maxFilesLabel()} arquivos MP4 por vez.`, "error");
    return;
  }
  try {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    fileInput.files = transfer.files;
    updateFileInfo();
    clearStatus();
  } catch {
    setStatus(
      "Seu navegador não conseguiu anexar os arquivos arrastados. Use o seletor de arquivos.",
      "error",
    );
  }
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (uploading) return;

  const files = selectedFiles();
  const validationError = validateFiles(files);
  if (validationError) {
    setStatus(validationError, "error");
    return;
  }

  const data = new FormData();
  for (const file of files) data.append("files", file);

  uploading = true;
  updateButtonState();
  progress.hidden = false;
  progress.value = 0;
  const fileLabel = files.length === 1 ? "Enviando arquivo…" : `Enviando ${files.length} arquivos…`;
  setStatus(fileLabel, "info");

  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");
  xhr.withCredentials = true;
  xhr.responseType = "json";

  xhr.upload.addEventListener("progress", (progressEvent) => {
    if (!progressEvent.lengthComputable) return;
    const percent = Math.round((progressEvent.loaded / progressEvent.total) * 100);
    progress.value = percent;
    setStatus(`${fileLabel} ${percent}%`, "info");
  });

  const finish = async (message, type = "info") => {
    uploading = false;
    await loadStatus();
    updateButtonState();
    const limitNote = type === "success" && !rateLimit.allowed
      ? ` Limite de envios atingido; próximo envio disponível em ${formatWait(rateLimit.retryAfterSec)}.`
      : "";
    setStatus(`${message}${limitNote}`, type);
  };

  xhr.addEventListener("load", () => {
    const body = xhr.response && typeof xhr.response === "object" ? xhr.response : {};
    if (xhr.status >= 200 && xhr.status < 300) {
      progress.value = 100;
      const count = Array.isArray(body.uploads) ? body.uploads.length : files.length;
      form.reset();
      updateFileInfo();
      const queued = count === 1
        ? "O arquivo entrou na fila de validação e ficará disponível após a aprovação de um admin."
        : `Os ${count} arquivos entraram na fila de validação e ficarão disponíveis após a aprovação de um admin.`;
      finish(`Envio recebido! ${queued}`, "success");
      return;
    }

    finish(errorMessageForResponse(xhr.status, body), "error");
  });

  xhr.addEventListener("error", () => {
    finish("Falha de rede durante o envio. Verifique sua conexão e tente novamente.", "error");
  });

  xhr.addEventListener("abort", () => {
    finish("O envio foi cancelado.", "error");
  });

  xhr.send(data);
});

updateFileInfo();
loadStatus();
