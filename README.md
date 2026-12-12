# BookMyShow Telegram Monitor

A server-side Telegram bot that checks BookMyShow continuously, plus a public live dashboard suitable for UptimeRobot. Add, inspect, pause, resume, edit, manually check, and delete multiple monitors from Telegram. When booking changes to open, it sends repeated warnings with a direct booking button.

## Setup

1. Message **@BotFather** in Telegram, run `/newbot`, and copy the token.
2. Install and start:

```bash
npm install
TELEGRAM_BOT_TOKEN="your-token" npm start
```

3. Open the new bot and send `/start`. The first chat to contact a fresh installation becomes its owner. For a fixed owner, set `TELEGRAM_CHAT_ID` to your numeric chat ID before starting.

Monitors are saved in `telegram-data.json` with private file permissions and survive restarts. Keep the Node process running with systemd, Docker, PM2, or another process manager.

If `DATABASE_URL` is set, monitor state is stored in PostgreSQL instead. This is the recommended deployment configuration because cloud service filesystems are commonly ephemeral.

## Controls

```text
/add BOOKMYSHOW_URL 1m high
/monitors
/check MONITOR_ID
/interval MONITOR_ID 30s
/priority MONITOR_ID high
/alerts MONITOR_ID 5
/pause MONITOR_ID
/resume MONITOR_ID
/delete MONITOR_ID
/status
```

Intervals support seconds (`30s`), minutes (`5m`), or hours (`1h`), from 15 seconds to 24 hours. Priorities are `high`, `normal`, and `low`; due high-priority checks run first. `/monitors` also provides buttons for common actions.

The default is five warning messages whenever a monitor transitions from closed to open. Set 1–10 repeats with `/alerts ID NUMBER`. It will not warn on every check while booking remains open; it alerts again if booking closes and later reopens.

## Environment

- `TELEGRAM_BOT_TOKEN` — required BotFather token
- `TELEGRAM_CHAT_ID` — optional fixed owner chat ID
- `DATA_FILE` — optional state path (default `./telegram-data.json`)
- `DATABASE_URL` — optional PostgreSQL connection string; takes precedence over `DATA_FILE`
- `PORT` — optional health/API port (default `4173`)

`GET /api/health` remains available for uptime checks. `POST /api/inspect` with `{ "url": "https://in.bookmyshow.com/..." }` remains available for diagnostics.

Booking is open when the fetched page contains the exact **Book ticket/Book tickets** action. Requests use browser network fingerprints because BookMyShow may reject plain Node.js clients.

## Render deployment

Create a **Web Service** with:

- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/api/health`
- Environment variable `TELEGRAM_BOT_TOKEN`: your BotFather token
- Environment variable `TELEGRAM_CHAT_ID`: your numeric Telegram chat ID (recommended)

For a free web-service setup, configure UptimeRobot to request `https://YOUR-SERVICE.onrender.com/api/health` every five minutes. The endpoint returns a fresh six-digit heartbeat and timestamp. The dashboard at `/` displays the heartbeat and all monitor states.

Set `DATABASE_URL` to a PostgreSQL connection string so monitors survive Render restarts and redeploys. Render's own free PostgreSQL currently expires after 30 days, so use a longer-lived external PostgreSQL provider if you need permanent free storage. Never place the database URL or Telegram token in source control.
