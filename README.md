# L4RI<br>

### L4RI is a small personal Fluxer bot i made for my friends server.<br>

It includes some general search features, such as youtube, wikipedia, image and web search, twitter and instagram embedding, inserting captions on images, user's avatar fetcher, AI features for text & image prompting and image generation, and notifying free games promotions from Steam and Epic.<br>

##  Objective and motive
This project started as a necessity when migrating from Discord to Fluxer due to dubious governmental decisions about it in Brazil. 

But what mainly motivated me to work on this project was to discover how to build a new kind of software i never used and practicing it, serving both as a real problem solution, aswell as helping me increase my programming skills and knowledge. It was also very fun.<br>

## Techologies used

The bot utilises the official Fluxer platform ```@fluxerjs/core ``` as the client library, and ```@fluxerjs/ws ``` ```@fluxerjs/rest ``` libraries for REST and WebSocket connection, running on Node and deployed through Docker.<br>

Additionaly, it uses such libraries for it features:

* `@napi-rs/canvas`: Image rendering and caption generation.
* `axios`: HTTP requests to external APIs and services.
* `groq-sdk`: Connecting to Groq for AI features.
* `yt-dlp-exec`: Downloading media from Instagram posts.
* `express` and `busboy`: Web upload page, admin panel, and streaming uploads.

and some APIs and external services:

* Groq API:  AI models platform.
* YouTube Data API: Youtube search.
* IsThereAnyDeal API: Free game deal tracking.
* Brave Search API: Web and image search.
* Wikipedia REST API: Article summaries and random articles.
* Pollinations AI: Image generation.

<br>

This project was coded with AI assistance, but mainly built by my own reasoning. 
## Folder structure

I tried to keep the folder structure philosophy as basic per file responsability separation.

Instead of keeping main command algorithm and any side helper algorithm used, i aimed for keeping it as short and direct of a flow and separate them.
 * `commands/`: Commands directory.
  * `config/`: Environment configuration. 
  * `core/`:   Bot's configuration.
  * `docker/`: Docker configuration.
  * `utils/`: Utilities directory.

## Requirements

* Node.js 22 or newer and npm.
* A Fluxer bot application and bot token.
* API keys for the services: YouTube, Groq, IsThereAnyDeal, and Brave Search. (all of them have free plans)
* Docker and Docker Compose are optional when running the bot in a container.

## Setup

1. Clone the repository and install the dependencies:

  ```sh
  npm install
  ```

2. Create the environment file from the provided template:

  ```sh
  cp config/.envexample config/.env
  ```

3. Edit `config/.env` and add your values:

  ```env
  FLUXER_BOT_TOKEN=your_fluxer_bot_token
  YOUTUBE_API_KEY=your_youtube_api_key
  GROQ_API_KEY=your_groq_api_key
  ITAD_API_KEY=your_isthereanydeal_api_key (OPTIONAL)
  BRAVE_API_KEY=your_brave_api_key
  CLIENT_ID=your_bot_client_id
  TARGET_GUILD_ID=your_fluxer_server_id
  TARGET_GAMESNOT_CHANNEL_ID=your_free_games_channel_id (OPTIONAL)
  WEB_PORT=3000
  ADMIN_PASSWORD=your_admin_panel_password
  ADMIN_SESSION_SECRET=a_long_random_secret_at_least_16_chars
  UPLOAD_DIR=/uploads
  ```

  The watch party and web server variables are listed in `config/.envexample`. Defaults:
  uploaded movies must be `.mp4` files between 350 MiB and 3 GiB. The upload directory is capped at 85 GiB, and uploads must leave a 1 GiB safety margin free on the host, whichever limit is reached first. Each upload submission accepts 1–3 `.mp4` files (each within the size limits) and consumes one quota unit regardless of how many files are in the batch. Uploads are limited to 2 submissions per IP per 24 hours and 1 concurrent upload globally.

4. Start the bot:

  ```sh
  npm start
  ```

  The public upload page (in Brazilian Portuguese) is served at `http://<host>:3000/upload` (no login required; uploads wait in the admin validation queue). The admin panel is at `http://<host>:3000/admin` and requires `ADMIN_PASSWORD`. The panel renames/removes movies, controls the active watch party (stop, change admin, change movie — changing either restarts the Java worker and shows the new admin URL), validates pending uploads (download, approve, reject), and manages anonymous IP rate-limit entries. The currently playing movie cannot be renamed or deleted. State is persisted in `UPLOAD_DIR/state.json` using anonymous HMAC-derived IP bucket keys and random public IDs only; raw IP addresses are never persisted or exposed.

  Web/upload environment variables:

  * `ADMIN_PASSWORD` (required) — admin login password.
  * `ADMIN_SESSION_SECRET` (required, ≥16 chars) — signs admin sessions and derives anonymous IP bucket keys.
  * `WEB_PORT` (default `3000`).
  * `UPLOAD_DIR` (default `/uploads`) — pending uploads, temp files, and queue state.
  * `UPLOAD_MIN_BYTES` / `UPLOAD_MAX_BYTES` (defaults `367001600` / `3221225472`, i.e. 350 MiB / 3 GiB).
  * `UPLOAD_RESERVE_BYTES` (default `91268055040` = 85 GiB) — hard cap on total space used by `UPLOAD_DIR`.
  * `UPLOAD_SAFETY_MARGIN_BYTES` (default `1073741824` = 1 GiB) — disk space kept free on the host. Available upload space is the lower of the remaining directory cap and `freeBytes - safetyMarginBytes`.
  * `UPLOAD_IP_DAILY_LIMIT` / `UPLOAD_MAX_CONCURRENT` (defaults `2` / `1`). Each submission of 1–3 files counts as one upload toward the IP daily limit.
  * `WEB_COOKIE_SECURE` (default `false`) and `WEB_TRUST_PROXY` (default `false`). Set `WEB_COOKIE_SECURE=true` if serving over HTTPS.

  The web app is exposed over plain HTTP; consider putting it behind an HTTPS reverse proxy. Open port `3000` in the host firewall/cloud security list, and ensure `WATCH_MEDIA_DIR` (`/movies` in Docker) and `UPLOAD_DIR` (`/uploads` in Docker) are writable/mounted as shown in `docker/docker-compose.yml`.

  Docker host path variables (set in `config/.env`, passed to Compose with `--env-file config/.env`). These are **host paths only**; Docker mounts them at the fixed container paths shown below, and `docker-compose.yml` pins `WATCH_MEDIA_DIR=/movies`, `UPLOAD_DIR=/uploads`, and `WATCH_JAR_PATH=/app/lib/watchparty.jar` inside the container:

  * `MOVIES_VPS_PATH` (default `/root/assets/movies`) — host path mounted at `/movies`.
  * `UPLOADS_VPS_PATH` (default `/root/assets/uploads`) — host path mounted at `/uploads`.

To run the bot with Docker, make sure `config/.env` is configured and run:

```sh
docker compose --env-file config/.env -f docker/docker-compose.yml up --build -d
```
<hr>
