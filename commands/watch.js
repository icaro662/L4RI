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

const USAGE = [
  "`!watch list` — List available movies",
  "`!watch start <movie filename>` — Start a watch party",
  "`!watch status` — Show the active room status",
  "`!watch stop` — Stop the active room (admin only)",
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

async function handleList(message) {
  try {
    const movies = await listMovies();

    if (movies.length === 0) {
      return replyEmbed(message, makeEmbed({
        type: "warning",
        title: "No movies available",
        description: "No .mp4 movies are available right now.",
      }));
    }

    const list = movies.map((name, index) => `${index + 1}. ${formatMovieName(name)}`).join("\n");
    let description = list;

    if (description.length > 1900) {
      description = `${description.slice(0, 1850)}\n... (list truncated)`;
    }

    return replyEmbed(message, makeEmbed({
      title: "Available movies",
      description,
    }));
  } catch (err) {
    logError("Watch", "Failed to list movies:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Could not list movies",
      description: "Could not read the movie list right now.",
    }));
  }
}

async function handleStart(message, args) {
  const movie = args.join(" ").trim();

  if (!movie) {
    return replyEmbed(message, makeEmbed({
      type: "warning",
      title: "Watch party start",
      description: "Usage: `!watch start <movie filename>`. Run `!watch list` to see available movies.",
    }));
  }

  try {
    const result = await startRoom({ movie, adminId: message.author?.id });

    if (!result.started) {
      if (result.reason === "already_running") {
        return replyEmbed(message, makeEmbed({
          type: "warning",
          title: "Watch party already running",
          description: `A watch party is already running for ${formatMovieName(result.movie)}.\nJoin: ${result.joinUrl}\nStop it with \`!watch stop\` before starting another.`,
        }));
      }

      if (result.reason === "starting") {
        return replyEmbed(message, makeEmbed({
          title: "Watch party starting",
          description: "A watch party is already starting. Please wait a moment and check `!watch status`.",
        }));
      }

      return replyEmbed(message, makeEmbed({
        type: "error",
        title: "Could not start watch party",
        description: "The watch party could not be started right now.",
      }));
    }

    await replyEmbed(message, makeEmbed({
      type: "success",
      title: "Watch party started",
      description: `Watch party started for ${formatMovieName(result.movie)}!`,
      fields: [{ name: "Join URL", value: result.joinUrl }],
    }));

    try {
      await message.author.send({
        embeds: [makeEmbed({
          title: "Watch party admin link",
          description: `Your watch party admin link for ${formatMovieName(result.movie)}:\n${result.adminUrl}\n\nKeep this link private — it grants admin access.`,
        })],
      });
    } catch (dmErr) {
      const reason = dmErr?.status || dmErr?.code || "DM delivery failed";
      logError("Watch", "Failed to DM watch party admin link:", reason);
      try {
        await replyEmbed(message, makeEmbed({
          type: "warning",
          title: "Admin link not delivered",
          description: "I started the room, but I could not DM you the admin link. Please enable direct messages from server members, stop the room with `!watch stop`, and start it again. The admin link was not posted publicly.",
        }));
      } catch (replyErr) {
        logError("Watch", "Failed to report DM failure in channel:", replyErr?.status || replyErr?.code || "reply failed");
      }
    }
  } catch (err) {
    logError("Watch", "Failed to start watch party:", err);
    await replyEmbed(message, makeEmbed({
      type: "error",
      title: "Failed to start watch party",
      description: `Could not start the watch party: ${err?.message || "unknown error"}`,
    }));
  }
}

async function handleStatus(message) {
  try {
    const status = await getStatus();

    if (!status.running) {
      return replyEmbed(message, makeEmbed({
        title: "Watch party status",
        description: "No watch party is currently running.",
      }));
    }

    return replyEmbed(message, makeEmbed({
      type: status.healthy ? "success" : "warning",
      title: "Watch party is running",
      fields: [
        { name: "Movie", value: formatMovieName(status.movie), inline: true },
        { name: "Uptime", value: formatUptime(status.uptimeSec), inline: true },
        { name: "Worker health", value: status.healthy ? "healthy" : "unreachable", inline: true },
        { name: "Join URL", value: status.joinUrl },
      ],
    }));
  } catch (err) {
    logError("Watch", "Failed to fetch watch party status:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Could not fetch watch party status",
      description: "Could not fetch the watch party status right now.",
    }));
  }
}

async function handleStop(message) {
  const active = getActiveSession();

  if (!active) {
    return replyEmbed(message, makeEmbed({
      title: "Watch party stop",
      description: "No watch party is currently running.",
    }));
  }

  if (message.author?.id !== active.adminId) {
    return replyEmbed(message, makeEmbed({
      type: "warning",
      title: "Watch party stop",
      description: "Only the user who started this watch party can stop it.",
    }));
  }

  try {
    const result = await stopRoom();

    if (!result.stopped) {
      return replyEmbed(message, makeEmbed({
        title: "Watch party stop",
        description: "No watch party is currently running.",
      }));
    }

    return replyEmbed(message, makeEmbed({
      type: "success",
      title: "Watch party stopped",
      description: `Stopped the watch party for ${formatMovieName(result.movie)}.`,
    }));
  } catch (err) {
    logError("Watch", "Failed to stop watch party:", err);
    return replyEmbed(message, makeEmbed({
      type: "error",
      title: "Failed to stop watch party",
      description: "Could not stop the watch party right now.",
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
      return handleList(message);
    case "start":
      return handleStart(message, args.slice(1));
    case "status":
      return handleStatus(message);
    case "stop":
      return handleStop(message);
    default:
      return replyEmbed(message, makeEmbed({
        title: "Watch party commands",
        description: USAGE,
      }));
  }
}
