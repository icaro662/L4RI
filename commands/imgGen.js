import { error as logError, log } from '../utils/logger.js';
import { createCooldown } from '../utils/cooldown.js';

const IMAGE_GEN_URL_BASE = 'https://image.pollinations.ai/prompt';

// Pollinations' free tier allows one image at a time, at least 45s apart per IP.
// The window starts when the request is received, not when the image finishes,
// and it is opened even by requests that later fail with a 5xx or a timeout.
const IMAGE_GEN_COOLDOWN_MS = 45_000;
const IMAGE_REQUEST_TIMEOUT_MS = 60_000;

// The free tier has a single slot per IP, so parallel generations would just
// fight over it. Allow one at a time and reject the rest immediately.
let generationInFlight = false;

// Shared across commands: every image request must respect the per-IP window.
const imageGenCooldown = createCooldown(IMAGE_GEN_COOLDOWN_MS);

/**
 * Reads a `Retry-After` header, which may be either seconds or an HTTP date.
 *
 * @param {string|null} headerValue
 * @returns {number|null} Delay in milliseconds, or null when absent/invalid.
 */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;

  const seconds = Number(headerValue);

  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const date = Date.parse(headerValue);

  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }

  return null;
}

async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Body already consumed or connection closed; nothing to clean up.
  }
}

/**
 * Sends exactly one image request and classifies the outcome.
 *
 * Pollinations serves the image synchronously, so polling is not needed. More
 * importantly, a retry inside the same command arrives while the 45s window
 * opened by the first request is still open, so it would always receive a 402.
 * Failed requests (5xx, timeouts) can still consume the free-tier slot, which
 * is why the caller keeps the cooldown started at request time.
 *
 * @param {string} url
 * @returns {Promise<
 *   { ready: true } |
 *   { ready: false, reason: 'rate_limited', retryInMs: number } |
 *   { ready: false, reason: 'transient', retryInMs: number|null }
 * >}
 */
async function requestImage(url) {
  const startedAt = Date.now();
  let response;

  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    log(
      'ImgGen',
      `Image request failed after ${Date.now() - startedAt}ms:`,
      error.message,
    );

    return { ready: false, reason: 'transient', retryInMs: null };
  }

  const contentType = response.headers.get('content-type') ?? '';
  const retryAfter = response.headers.get('retry-after');
  const retryInMs = parseRetryAfterMs(retryAfter);

  log(
    'ImgGen',
    `Image request status=${response.status} content-type=${contentType || 'none'} retry-after=${retryAfter ?? 'none'} elapsed=${Date.now() - startedAt}ms`,
  );

  if (response.ok && contentType.startsWith('image/')) {
    try {
      await response.arrayBuffer();
      return { ready: true };
    } catch {
      // The image arrived but the body could not be read; the server still
      // used a generation slot, so retrying here would only get a 402.
      return { ready: false, reason: 'transient', retryInMs: null };
    }
  }

  await discardBody(response);

  // The free slot is closed: fail fast and use the server's Retry-After.
  if (response.status === 402 || response.status === 429) {
    return {
      ready: false,
      reason: 'rate_limited',
      retryInMs: retryInMs ?? IMAGE_GEN_COOLDOWN_MS,
    };
  }

  // 5xx and non-image 200s are transient. The request may already have opened
  // the free-tier window, so the caller reports the failure and keeps the
  // cooldown instead of retrying immediately.
  return { ready: false, reason: 'transient', retryInMs };
}

export async function handleImageGen(message, args) {
  // Step 1: Extract and validate prompt from command arguments.
  const prompt = args.join(" ");

  if (!prompt) {
    return message.reply({
      ping: false,
      content: "Usage: !imagine [your prompt]",
    });
  }

  // Step 2: Reject concurrent calls while a generation is already running.
  if (generationInFlight) {
    return message.reply({
      ping: false,
      content: "Já existe uma geração de imagem em andamento. Aguarde...",
    });
  }

  // Step 3: Block calls that arrive while the per-IP window is still open.
  const remainingMs = imageGenCooldown.remainingMs();

  if (remainingMs > 0) {
    const seconds = Math.ceil(remainingMs / 1000);

    return message.reply({
      ping: false,
      content: `Geração de imagem em intervalo. Tente novamente em ${seconds} segundos.`,
    });
  }

  generationInFlight = true;

  let loadingMessage;

  try {
    // Step 4: Send initial progress embed to the channel.
    loadingMessage = await message.reply({
      ping: false,
      embeds: [{
        title: "Gerando imagem...",
        description: `Prompt: **${prompt}**`,
        color: 0x5865F2,
      }]
    });

    // Step 5: Construct Pollinations AI image URL with encoded prompt.
    const imageUrl = `${IMAGE_GEN_URL_BASE}/${encodeURIComponent(prompt)}`;

    // Step 6: Start the cooldown before the request. Pollinations anchors its
    // 45s window at request start, and even failed requests can consume it.
    imageGenCooldown.start();

    const result = await requestImage(imageUrl);

    if (!result.ready) {
      if (result.reason === 'rate_limited') {
        // The server's Retry-After is authoritative; sync the local window.
        imageGenCooldown.sync(result.retryInMs);

        const seconds = Math.ceil(result.retryInMs / 1000);

        return await loadingMessage.edit({
          embeds: [{
            title: "Geração de imagem em intervalo.",
            description: `A API está no intervalo entre gerações. Por favor, tente novamente em ${seconds} segundos.`,
            color: 0xFF0000,
          }]
        });
      }

      // 5xx, timeout or a non-image body: the slot may already be used, so do
      // not retry inside this command. Report the failure and keep the local
      // window so the next command waits instead of hitting a guaranteed 402.
      const waitMs = imageGenCooldown.remainingMs();
      const waitSeconds = Math.ceil(waitMs / 1000);
      const description = waitSeconds > 0
        ? `A API não retornou uma imagem e pode ter consumido o intervalo. Tente novamente em ${waitSeconds} segundos.`
        : "A API não retornou uma imagem. Tente novamente em instantes.";

      return await loadingMessage.edit({
        embeds: [{
          title: "Não foi possível gerar a imagem agora.",
          description,
          color: 0xFF0000,
        }]
      });
    }

    // Step 7: Edit loading message to present the now-cached image embed.
    await loadingMessage.edit({
      embeds: [{
        title: prompt,
        image: { url: imageUrl },
        color: 0x5865F2,
      }]
    });

  } catch (error) {
    // Step 8: Catch and log unexpected generation errors, reporting failure to user.
    logError('ImgGen', 'Image generation error:', error);

    const failureEmbed = {
      title: "Geração de imagem falhou.",
      description: `Um erro inesperado ocorreu: \`${error.message}\``,
      color: 0xFF0000,
    };

    if (loadingMessage) {
      // Replace the progress embed instead of leaving it stuck forever.
      await loadingMessage.edit({ embeds: [failureEmbed] }).catch(() => {});
      return;
    }

    await message.reply({ ping: false, embeds: [failureEmbed] });
  } finally {
    generationInFlight = false;
  }
}
