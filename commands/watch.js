/**
 * Command for managing the on-demand Java watch-party worker (!watch).
 */
import { error as logError } from "../utils/logger.js";
import {
  getActiveSession,
  getStatus,
  listMovies,
  startRoom,
  stopRoom,
} from "../services/watchPartyService.js";

const COLORS = {
  info: 0x5865f2,
  success: 0x00ff00,
  warning: 0xffff00,
  error: 0xff0000,
};

const MOVIES_PER_PAGE = 10;

const USAGE = [
  "`!watch list [página]` — Lista os filmes disponíveis",
  "`!watch start <número>` — Inicia uma watch party",
  "`!watch status` — Mostra o status da sala ativa",
  "`!watch stop` — Encerra a sala ativa (somente admin)",
].join("\n");

function makeEmbed({ type = "info", title, description, fields }) {
  const embed = { title, color: COLORS[type] || COLORS.info };
  if (description) embed.description = description;
  if (fields?.length) embed.fields = fields;
  return embed;
}

function replyEmbed(message, embed) {
  return message.reply({ ping: false, embeds: [embed] });
}

function formatMovieName(movie) {
  return `\`${String(movie).replace(/`/g, "'")}\``;
}

function formatUptime(totalSeconds) {
  const seconds = Number.isFinite(Number(totalSeconds))
    ? Math.max(0, Math.floor(Number(totalSeconds)))
    : 0;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (hours > 0) return `${hours}h ${minutes}m ${secs}s`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function parsePositiveInteger(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function handleList(message, args = []) {
  const requestedPage = args[0] === undefined ? 1 : parsePositiveInteger(args[0]);
  if (args.length > 0 && requestedPage === null) {
    return replyEmbed(message, makeEmbed({
      type: "warning",
      title: "Lista de filmes",
      description: "Use `!watch list [página]`, por exemplo `!watch list 1`.",
    }));
  }

  try {
    const movies = await listMovies();

    if (movies.length === 0) {
      return replyEmbed(message, makeEmbed({
        type: "warning",
        title: "Nenhum filme disponível",
        description: "Nenhum arquivo .mp4 está disponível no momento.",
      }));
    }

    const totalPages = Math.max(1, Math.ceil(movies.length / MOVIES_PER_PAGE));
    const page = requestedPage ?? 1;
    if (page > totalPages) {
      return replyEmbed(message, makeEmbed({
        type: "warning",
        title: "Página não encontrada",
        description: `A lista tem ${totalPages} página(s). Use \`!watch list 1\` para começar.`,
      }));
    }

    const start = (page - 1) * MOVIES_PER_PAGE;
    const pageMovies = movies.slice(start, start + MOVIES_PER_PAGE);
    const lines = pageMovies.map((name, offset) => `${start + offset + 1}. ${formatMovieName(name)}`);
    let description = lines.join("\n");
    if (totalPages > 1) {
      const nextPage = page < totalPages ? page + 1 : 1;
      description += `\n\nPágina ${page}/${totalPages} · Próxima: \`!watch list ${nextPage}\``;
    }

    return replyEmbed(message, makeEmbed({
      title: `Filmes disponíveis (${movies.length})`,
      description,
    }));
  } catch (err) {
    logError("Watch", "Failed to list movies:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Não foi possível listar os filmes",
      description: "Não foi possível ler a lista de filmes agora.",
    }));
  }
}

async function resolveStartSelection(args) {
  const selection = args.join(" ").trim();
  if (!selection) {
    return { error: "Use `!watch start <número>`. Rode `!watch list` para ver os filmes disponíveis." };
  }

  if (/^\d+$/.test(selection)) {
    const index = parsePositiveInteger(selection);
    let movies;
    try {
      movies = await listMovies();
    } catch (err) {
      logError("Watch", "Failed to list movies for selection:", err);
      return { error: "Não foi possível consultar a lista de filmes agora." };
    }

    if (movies.length === 0) {
      return { error: "Nenhum arquivo .mp4 está disponível no momento." };
    }
    if (index === null || index > movies.length) {
      return { error: `Índice inválido. Escolha um número entre 1 e ${movies.length} na lista de \`!watch list\`.` };
    }
    return { movie: movies[index - 1] };
  }

  return { movie: selection };
}

async function handleStart(message, args) {
  const selection = await resolveStartSelection(args);
  if (selection.error) {
    return replyEmbed(message, makeEmbed({
      type: "warning",
      title: "Iniciar watch party",
      description: selection.error,
    }));
  }

  try {
    const result = await startRoom({ movie: selection.movie, adminId: message.author?.id });

    if (!result.started) {
      if (result.reason === "already_running") {
        return replyEmbed(message, makeEmbed({
          type: "warning",
          title: "Watch party já está em andamento",
          description: `Já existe uma watch party para ${formatMovieName(result.movie)}.\nEntrar: ${result.joinUrl}\nEncerre com \`!watch stop\` antes de iniciar outra.`,
        }));
      }

      if (result.reason === "starting") {
        return replyEmbed(message, makeEmbed({
          title: "Iniciando watch party",
          description: "Uma watch party já está sendo iniciada. Aguarde um momento e consulte `!watch status`.",
        }));
      }

      return replyEmbed(message, makeEmbed({
        type: "error",
        title: "Não foi possível iniciar a watch party",
        description: "A watch party não pôde ser iniciada agora.",
      }));
    }

    await replyEmbed(message, makeEmbed({
      type: "success",
      title: "Watch party iniciada",
      description: `Watch party iniciada para ${formatMovieName(result.movie)}!`,
      fields: [{ name: "URL de entrada", value: result.joinUrl }],
    }));

    try {
      await message.author.send({
        embeds: [makeEmbed({
          title: "Link de administração da watch party",
          description: `Seu link de administração para ${formatMovieName(result.movie)}:\n${result.adminUrl}\n\nMantenha este link privado — ele concede acesso de administrador.`,
        })],
      });
    } catch (dmErr) {
      const reason = dmErr?.status || dmErr?.code || "DM delivery failed";
      logError("Watch", "Failed to DM watch party admin link:", reason);
      try {
        await replyEmbed(message, makeEmbed({
          type: "warning",
          title: "Link de administração não entregue",
          description: "Iniciei a sala, mas não consegui enviar o link de administração por mensagem direta. Ative mensagens diretas de membros do servidor, encerre a sala com `!watch stop` e inicie novamente. O link não foi publicado no canal.",
        }));
      } catch (replyErr) {
        logError("Watch", "Failed to report DM failure in channel:", replyErr?.status || replyErr?.code || "reply failed");
      }
    }
  } catch (err) {
    logError("Watch", "Failed to start watch party:", err);
    await replyEmbed(message, makeEmbed({
      type: "error",
      title: "Falha ao iniciar a watch party",
      description: "Não foi possível iniciar a watch party agora. Verifique o filme escolhido e tente novamente.",
    }));
  }
}

async function handleStatus(message) {
  try {
    const status = await getStatus();

    if (!status.running) {
      return replyEmbed(message, makeEmbed({
        title: "Status da watch party",
        description: "Nenhuma watch party está em andamento no momento.",
      }));
    }

    return replyEmbed(message, makeEmbed({
      type: status.healthy ? "success" : "warning",
      title: "Watch party em andamento",
      fields: [
        { name: "Filme", value: formatMovieName(status.movie), inline: true },
        { name: "Tempo ativo", value: formatUptime(status.uptimeSec), inline: true },
        { name: "Servidor", value: status.healthy ? "saudável" : "indisponível", inline: true },
        { name: "URL de entrada", value: status.joinUrl },
      ],
    }));
  } catch (err) {
    logError("Watch", "Failed to fetch watch party status:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Não foi possível consultar o status",
      description: "Não foi possível consultar o status da watch party agora.",
    }));
  }
}

async function handleStop(message) {
  const active = getActiveSession();

  if (!active) {
    return replyEmbed(message, makeEmbed({
      title: "Encerrar watch party",
      description: "Nenhuma watch party está em andamento no momento.",
    }));
  }

  if (message.author?.id !== active.adminId) {
    return replyEmbed(message, makeEmbed({
      type: "warning",
      title: "Encerrar watch party",
      description: "Somente quem iniciou esta watch party pode encerrá-la.",
    }));
  }

  try {
    const result = await stopRoom();

    if (!result.stopped) {
      return replyEmbed(message, makeEmbed({
        title: "Encerrar watch party",
        description: "Nenhuma watch party está em andamento no momento.",
      }));
    }

    return replyEmbed(message, makeEmbed({
      type: "success",
      title: "Watch party encerrada",
      description: `Watch party de ${formatMovieName(result.movie)} encerrada.`,
    }));
  } catch (err) {
    logError("Watch", "Failed to stop watch party:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Falha ao encerrar a watch party",
      description: "Não foi possível encerrar a watch party agora.",
    }));
  }
}

/**
 * Entry point for !watch.
 *
 * @param {Object} message - Fluxer message object.
 * @param {string[]} args - Subcommand and its arguments.
 * @returns {Promise<void>}
 */
export async function handleWatch(message, args = []) {
  const subcommand = (args[0] || "").toLowerCase();

  switch (subcommand) {
    case "list":
      return handleList(message, args.slice(1));
    case "start":
      return handleStart(message, args.slice(1));
    case "status":
      return handleStatus(message);
    case "stop":
      return handleStop(message);
    default:
      return replyEmbed(message, makeEmbed({
        title: "Comandos da watch party",
        description: USAGE,
      }));
  }
}
