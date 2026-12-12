import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

const PRIORITIES = { high: 0, normal: 1, low: 2 };
const MIN_INTERVAL = 15;

function escapeHtml(value = "") {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function parseInterval(value) {
  const match = String(value || "").trim().toLowerCase().match(/^(\d+)(s|m|h)?$/);
  if (!match) return null;
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600 }[match[2] || "s"]);
  return seconds >= MIN_INTERVAL && seconds <= 86_400 ? seconds : null;
}

function duration(seconds) {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export class JsonStore {
  constructor(file) { this.file = file; this.data = { ownerChatId: null, monitors: [] }; }
  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8"));
      this.data = { ownerChatId: parsed.ownerChatId || null, monitors: Array.isArray(parsed.monitors) ? parsed.monitors : [] };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    return this.data;
  }
  async save() {
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, this.file);
  }
}

export class PostgresStore extends JsonStore {
  constructor(url) { super(""); this.url = url; this.pool = null; }
  async connect() {
    if (this.pool) return;
    const { Pool } = await import("pg");
    this.pool = new Pool({ connectionString: this.url, ssl: this.url.includes("localhost") ? false : { rejectUnauthorized: false }, max: 2 });
    await this.pool.query("CREATE TABLE IF NOT EXISTS bot_state (id INTEGER PRIMARY KEY CHECK (id = 1), data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  }
  async load() {
    await this.connect();
    const result = await this.pool.query("SELECT data FROM bot_state WHERE id = 1");
    if (result.rows[0]?.data) {
      const parsed = result.rows[0].data;
      this.data = { ownerChatId: parsed.ownerChatId || null, monitors: Array.isArray(parsed.monitors) ? parsed.monitors : [] };
    }
    return this.data;
  }
  async save() {
    await this.connect();
    await this.pool.query("INSERT INTO bot_state (id, data, updated_at) VALUES (1, $1::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()", [JSON.stringify(this.data)]);
  }
}

export class TelegramMonitorBot {
  constructor({ token, chatId, dataFile, inspect, fetchImpl = fetch, store }) {
    this.token = token; this.configuredChatId = chatId ? String(chatId) : "";
    this.store = store || new JsonStore(dataFile); this.inspect = inspect; this.fetch = fetchImpl;
    this.offset = 0; this.running = true; this.checking = new Set();
  }

  async api(method, body = {}) {
    const response = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const payload = await response.json();
    if (!payload.ok) throw new Error(`Telegram ${method}: ${payload.description || response.status}`);
    return payload.result;
  }

  send(chatId, text, extra = {}) {
    return this.api("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
  }

  keyboard(monitor) {
    return { inline_keyboard: [
      [{ text: monitor.active ? "⏸ Pause" : "▶️ Resume", callback_data: `toggle:${monitor.id}` }, { text: "🔄 Check now", callback_data: `check:${monitor.id}` }],
      [{ text: "⚡ High", callback_data: `priority:${monitor.id}:high` }, { text: "Normal", callback_data: `priority:${monitor.id}:normal` }, { text: "🌙 Low", callback_data: `priority:${monitor.id}:low` }],
      [{ text: "15s", callback_data: `interval:${monitor.id}:15` }, { text: "1m", callback_data: `interval:${monitor.id}:60` }, { text: "5m", callback_data: `interval:${monitor.id}:300` }, { text: "15m", callback_data: `interval:${monitor.id}:900` }],
      [{ text: "🗑 Delete", callback_data: `deleteask:${monitor.id}` }]
    ] };
  }

  monitorText(m) {
    const state = m.active ? (m.lastStatus === "open" ? "🟢 OPEN" : m.lastStatus === "closed" ? "🔴 Closed" : "⚪ Not checked") : "⏸ Paused";
    const checked = m.lastCheckedAt ? new Date(m.lastCheckedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "never";
    return `<b>${escapeHtml(m.name || "BookMyShow monitor")}</b>\n${state} · ${escapeHtml(m.priority)} priority · every ${duration(m.intervalSeconds)}\nID: <code>${m.id}</code>\nLast check: ${escapeHtml(checked)}${m.lastError ? `\nError: ${escapeHtml(m.lastError)}` : ""}\n<a href="${escapeHtml(m.url)}">Open BookMyShow</a>`;
  }

  ownerAllows(chatId) {
    const expected = this.configuredChatId || (this.store.data.ownerChatId && String(this.store.data.ownerChatId));
    return !expected || String(chatId) === expected;
  }
  async claim(chatId) {
    if (this.configuredChatId || this.store.data.ownerChatId) return;
    this.store.data.ownerChatId = String(chatId); await this.store.save();
  }
  find(id) { return this.store.data.monitors.find((m) => m.id === id); }

  async add(chatId, args) {
    const [url, intervalText = "1m", priorityText = "normal"] = args;
    if (!url) return this.send(chatId, "Usage: <code>/add BOOKMYSHOW_URL [30s|1m|5m] [high|normal|low]</code>");
    const intervalSeconds = parseInterval(intervalText), priority = priorityText.toLowerCase();
    if (!intervalSeconds) return this.send(chatId, "Interval must be from 15s to 24h, for example <code>30s</code> or <code>5m</code>.");
    if (!(priority in PRIORITIES)) return this.send(chatId, "Priority must be high, normal, or low.");
    let result;
    try { result = await this.inspect(url); }
    catch (error) { return this.send(chatId, `❌ Could not add monitor: ${escapeHtml(error.message)}`); }
    const monitor = { id: randomUUID().slice(0, 8), url: result.url || url, name: result.movie || "BookMyShow movie", intervalSeconds,
      priority, active: true, alertCount: 5, lastStatus: result.status, lastCheckedAt: new Date().toISOString(),
      nextCheckAt: Date.now() + intervalSeconds * 1000, lastError: "" };
    this.store.data.monitors.push(monitor); await this.store.save();
    await this.send(chatId, `✅ Monitor added.\n\n${this.monitorText(monitor)}`, { reply_markup: this.keyboard(monitor) });
    if (result.status === "open") await this.alertOpen(monitor, result);
  }

  async command(message) {
    const chatId = message.chat.id;
    if (!this.ownerAllows(chatId)) return this.send(chatId, "⛔ This bot is private.");
    await this.claim(chatId);
    const [raw = "", ...args] = (message.text || "").trim().split(/\s+/), command = raw.toLowerCase().split("@")[0];
    if (["/start", "/help"].includes(command)) return this.send(chatId,
      "<b>BookMyShow Monitor</b>\n\n/add URL [interval] [priority] — add a movie\n/monitors — view and control all\n/check ID — check now\n/interval ID 30s — change frequency\n/priority ID high — change priority\n/alerts ID 5 — repeat warning 1–10 times\n/pause ID · /resume ID · /delete ID\n/status — bot summary\n\nThe bot alerts when booking changes to open.");
    if (command === "/add") return this.add(chatId, args);
    if (command === "/monitors") {
      if (!this.store.data.monitors.length) return this.send(chatId, "No monitors yet. Use <code>/add BOOKMYSHOW_URL</code>.");
      for (const monitor of [...this.store.data.monitors].sort((a, b) => PRIORITIES[a.priority] - PRIORITIES[b.priority]))
        await this.send(chatId, this.monitorText(monitor), { reply_markup: this.keyboard(monitor) });
      return;
    }
    if (command === "/status") { const all = this.store.data.monitors; return this.send(chatId, `🤖 Running\n${all.filter((m) => m.active).length} active / ${all.length} total\n${this.checking.size} checking now`); }
    const monitor = this.find(args[0]);
    if (!monitor) return this.send(chatId, "Monitor not found. Use /monitors to see its ID.");
    if (command === "/check") return this.runCheck(monitor, true);
    if (command === "/pause" || command === "/resume") { monitor.active = command === "/resume"; monitor.nextCheckAt = Date.now(); await this.store.save(); return this.send(chatId, monitor.active ? "▶️ Resumed." : "⏸ Paused."); }
    if (command === "/delete") { this.store.data.monitors = this.store.data.monitors.filter((m) => m !== monitor); await this.store.save(); return this.send(chatId, "🗑 Monitor deleted."); }
    if (command === "/interval") { const value = parseInterval(args[1]); if (!value) return this.send(chatId, "Use an interval from 15s to 24h."); monitor.intervalSeconds = value; monitor.nextCheckAt = Date.now() + value * 1000; await this.store.save(); return this.send(chatId, `⏱ Interval changed to ${duration(value)}.`); }
    if (command === "/priority") { const value = (args[1] || "").toLowerCase(); if (!(value in PRIORITIES)) return this.send(chatId, "Use high, normal, or low."); monitor.priority = value; await this.store.save(); return this.send(chatId, `⚡ Priority changed to ${value}.`); }
    if (command === "/alerts") { const value = Number(args[1]); if (!Number.isInteger(value) || value < 1 || value > 10) return this.send(chatId, "Alert repetitions must be 1–10."); monitor.alertCount = value; await this.store.save(); return this.send(chatId, `🔔 Open warnings set to ${value}.`); }
    return this.send(chatId, "Unknown command. Use /help.");
  }

  async callback(query) {
    const chatId = query.message?.chat?.id;
    if (!chatId || !this.ownerAllows(chatId)) return this.api("answerCallbackQuery", { callback_query_id: query.id, text: "Private bot", show_alert: true });
    const [action, id, value] = (query.data || "").split(":"), monitor = this.find(id);
    if (!monitor) return this.api("answerCallbackQuery", { callback_query_id: query.id, text: "Monitor no longer exists", show_alert: true });
    let answer = "Updated";
    if (action === "toggle") { monitor.active = !monitor.active; monitor.nextCheckAt = Date.now(); answer = monitor.active ? "Resumed" : "Paused"; }
    else if (action === "priority" && value in PRIORITIES) { monitor.priority = value; answer = `Priority: ${value}`; }
    else if (action === "interval" && parseInterval(value)) { monitor.intervalSeconds = parseInterval(value); monitor.nextCheckAt = Date.now() + monitor.intervalSeconds * 1000; answer = `Every ${duration(monitor.intervalSeconds)}`; }
    else if (action === "check") { await this.api("answerCallbackQuery", { callback_query_id: query.id, text: "Checking…" }); return this.runCheck(monitor, true); }
    else if (action === "deleteask") { await this.api("answerCallbackQuery", { callback_query_id: query.id }); return this.send(chatId, `Delete <b>${escapeHtml(monitor.name)}</b>?`, { reply_markup: { inline_keyboard: [[{ text: "Yes, delete", callback_data: `delete:${id}` }, { text: "Keep it", callback_data: `keep:${id}` }]] } }); }
    else if (action === "delete") { this.store.data.monitors = this.store.data.monitors.filter((m) => m !== monitor); answer = "Deleted"; }
    else if (action === "keep") answer = "Kept";
    await this.store.save(); await this.api("answerCallbackQuery", { callback_query_id: query.id, text: answer });
    if (!["delete", "keep"].includes(action)) await this.api("editMessageText", { chat_id: chatId, message_id: query.message.message_id, text: this.monitorText(monitor), parse_mode: "HTML", disable_web_page_preview: true, reply_markup: this.keyboard(monitor) });
  }

  async alertOpen(monitor, result) {
    const chatId = this.configuredChatId || this.store.data.ownerChatId;
    if (!chatId) return;
    const url = result.bookingUrl || monitor.url;
    const text = `🚨🚨 <b>BOOKING OPEN</b> 🚨🚨\n\n<b>${escapeHtml(result.movie || monitor.name)}</b>\n${escapeHtml(result.place || "")}\n\n<a href="${escapeHtml(url)}">BOOK NOW ON BOOKMYSHOW</a>`;
    for (let i = 1; i <= monitor.alertCount; i++) {
      await this.send(chatId, `${text}\n\nWarning ${i}/${monitor.alertCount}`, { reply_markup: { inline_keyboard: [[{ text: "🎟 BOOK NOW", url }]] } });
      if (i < monitor.alertCount) await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));
    }
  }

  async runCheck(monitor, manual = false) {
    if (this.checking.has(monitor.id)) return;
    this.checking.add(monitor.id); const chatId = this.configuredChatId || this.store.data.ownerChatId;
    try {
      const result = await this.inspect(monitor.url), becameOpen = result.status === "open" && monitor.lastStatus !== "open";
      monitor.name = result.movie || monitor.name; monitor.lastStatus = result.status; monitor.lastCheckedAt = new Date().toISOString(); monitor.lastError = "";
      if (becameOpen) await this.alertOpen(monitor, result);
      if (manual && chatId) await this.send(chatId, `${result.status === "open" ? "🟢 Booking is OPEN" : "🔴 Booking is not open"}\n\n${this.monitorText(monitor)}`, { reply_markup: this.keyboard(monitor) });
    } catch (error) { monitor.lastError = error.message; monitor.lastCheckedAt = new Date().toISOString(); if (manual && chatId) await this.send(chatId, `❌ Check failed: ${escapeHtml(error.message)}`); }
    finally { monitor.nextCheckAt = Date.now() + monitor.intervalSeconds * 1000; this.checking.delete(monitor.id); await this.store.save(); }
  }

  async tick() {
    const due = this.store.data.monitors.filter((m) => m.active && (m.nextCheckAt || 0) <= Date.now()).sort((a, b) => PRIORITIES[a.priority] - PRIORITIES[b.priority]);
    await Promise.all(due.slice(0, 3).map((monitor) => this.runCheck(monitor)));
  }
  async poll() {
    while (this.running) {
      try {
        const updates = await this.api("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
        for (const update of updates) { this.offset = update.update_id + 1; try { if (update.message?.text) await this.command(update.message); else if (update.callback_query) await this.callback(update.callback_query); } catch (error) { console.error("Telegram update failed:", error); } }
      } catch (error) { console.error("Telegram polling failed:", error.message); await new Promise((resolveDelay) => setTimeout(resolveDelay, 3000)); }
    }
  }
  async start() {
    await this.store.load();
    await this.api("setMyCommands", { commands: [{ command: "add", description: "Add a movie monitor" }, { command: "monitors", description: "View and control monitors" }, { command: "status", description: "Bot status" }, { command: "help", description: "Commands and examples" }] });
    setInterval(() => this.tick().catch(console.error), 1000);
    console.log(`Telegram bot active with ${this.store.data.monitors.length} monitor(s).`);
    return this.poll();
  }
}

export async function startTelegramBot({ inspect }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.warn("TELEGRAM_BOT_TOKEN is not set; Telegram monitoring is disabled. See README.md."); return null; }
  const store = process.env.DATABASE_URL ? new PostgresStore(process.env.DATABASE_URL) : new JsonStore(resolve(process.env.DATA_FILE || "./telegram-data.json"));
  const bot = new TelegramMonitorBot({ token, chatId: process.env.TELEGRAM_CHAT_ID, dataFile: resolve(process.env.DATA_FILE || "./telegram-data.json"), inspect, store });
  bot.start().catch((error) => console.error("Telegram bot stopped:", error));
  return bot;
}

export { duration, parseInterval };
