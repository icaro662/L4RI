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

const USAGE = [
  "**Watch party commands**",
  "`!watch list` — List available movies",
  "`!watch start <movie filename>` — Start a watch party",
  "`!watch status` — Show the active room status",
  "`!watch stop` — Stop the active room (admin only)",
].join("\n");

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
      return message.reply({
        ping: false,
        content: "No .mp4 movies are available right now.",
      });
    }

    const list = movies.map((name, index) => `${index + 1}. ${formatMovieName(name)}`).join("\n");
    let content = `Available movies:\n${list}`;

    if (content.length > 1900) {
      content = `${content.slice(0, 1850)}\n... (list truncated)`;
    }

    return message.reply({ ping: false, content });
  } catch (err) {
    logError("Watch", "Failed to list movies:", err);
    return message.reply({
      ping: false,
      content: "Could not read the movie list right now.",
    });
  }
}

async function handleStart(message, args) {
  const movie = args.join(" ").trim();

  if (!movie) {
    return message.reply({
      ping: false,
      content: "Usage: `!watch start <movie filename>`. Run `!watch list` to see available movies.",
    });
  }

  try {
    const result = await startRoom({ movie, adminId: message.author?.id });

    if (!result.started) {
      if (result.reason === "already_running") {
        return message.reply({
          ping: false,
          content: `A watch party is already running for ${formatMovieName(result.movie)}.\nJoin: ${result.joinUrl}\nStop it with \`!watch stop\` before starting another.`,
        });
      }

      if (result.reason === "starting") {
        return message.reply({
          ping: false,
          content: "A watch party is already starting. Please wait a moment and check `!watch status`.",
        });
      }

      return message.reply({
        ping: false,
        content: "The watch party could not be started right now.",
      });
    }

    await message.reply({
      ping: false,
      content: `Watch party started for ${formatMovieName(result.movie)}!\nJoin here: ${result.joinUrl}`,
    });

    try {
      await message.author.send({
        content: `Your watch party admin link for ${formatMovieName(result.movie)}:\n${result.adminUrl}\n\nKeep this link private — it grants admin access.`,
      });
    } catch (dmErr) {
      const reason = dmErr?.status || dmErr?.code || "DM delivery failed";
      logError("Watch", "Failed to DM watch party admin link:", reason);
      try {
        await message.reply({
          ping: false,
          content: "I started the room, but I could not DM you the admin link. Please enable direct messages from server members, stop the room with `!watch stop`, and start it again. The admin link was not posted publicly.",
        });
      } catch (replyErr) {
        logError("Watch", "Failed to report DM failure in channel:", replyErr?.status || replyErr?.code || "reply failed");
      }
    }
  } catch (err) {
    logError("Watch", "Failed to start watch party:", err);
    await message.reply({
      ping: false,
      content: `Could not start the watch party: ${err?.message || "unknown error"}`,
    });
  }
}

async function handleStatus(message) {
  try {
    const status = await getStatus();

    if (!status.running) {
      return message.reply({
        ping: false,
        content: "No watch party is currently running.",
      });
    }

    return message.reply({
      ping: false,
      content: [
        "Watch party is running.",
        `Movie: ${formatMovieName(status.movie)}`,
        `Uptime: ${formatUptime(status.uptimeSec)}`,
        `Worker health: ${status.healthy ? "healthy" : "unreachable"}`,
        `Join: ${status.joinUrl}`,
      ].join("\n"),
    });
  } catch (err) {
    logError("Watch", "Failed to fetch watch party status:", err);
    return message.reply({
      ping: false,
      content: "Could not fetch the watch party status right now.",
    });
  }
}

async function handleStop(message) {
  const active = getActiveSession();

  if (!active) {
    return message.reply({
      ping: false,
      content: "No watch party is currently running.",
    });
  }

  if (message.author?.id !== active.adminId) {
    return message.reply({
      ping: false,
      content: "Only the user who started this watch party can stop it.",
    });
  }

  try {
    const result = await stopRoom();

    if (!result.stopped) {
      return message.reply({
        ping: false,
        content: "No watch party is currently running.",
      });
    }

    return message.reply({
      ping: false,
      content: `Stopped the watch party for ${formatMovieName(result.movie)}.`,
    });
  } catch (err) {
    logError("Watch", "Failed to stop watch party:", err);
    return message.reply({
      ping: false,
      content: "Could not stop the watch party right now.",
    });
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
      return message.reply({ ping: false, content: USAGE });
  }
}
