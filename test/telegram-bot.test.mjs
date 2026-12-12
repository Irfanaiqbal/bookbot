import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JsonStore, TelegramMonitorBot, duration, parseInterval } from "../telegram-bot.mjs";

test("parses safe monitoring intervals", () => {
  assert.equal(parseInterval("15s"), 15);
  assert.equal(parseInterval("5m"), 300);
  assert.equal(parseInterval("1h"), 3600);
  assert.equal(parseInterval("14s"), null);
  assert.equal(parseInterval("2 days"), null);
  assert.equal(duration(300), "5m");
});

test("persists owner and monitors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bms-bot-"));
  const file = join(directory, "state.json"), store = new JsonStore(file);
  store.data.ownerChatId = "42"; store.data.monitors.push({ id: "movie1" });
  await store.save();
  const loaded = new JsonStore(file); await loaded.load();
  assert.equal(loaded.data.ownerChatId, "42");
  assert.equal(loaded.data.monitors[0].id, "movie1");
  assert.equal(JSON.parse(await readFile(file, "utf8")).monitors.length, 1);
});

test("alerts once on a closed-to-open transition", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bms-bot-"));
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { status: 200, json: async () => ({ ok: true, result: {} }) };
  };
  const bot = new TelegramMonitorBot({ token: "test", chatId: "42", dataFile: join(directory, "state.json"), fetchImpl,
    inspect: async () => ({ status: "open", movie: "Example", place: "Kochi", url: "https://in.bookmyshow.com/movies/kochi/example/ET00123456" }) });
  const monitor = { id: "movie1", name: "Example", url: "https://in.bookmyshow.com/movies/kochi/example/ET00123456", intervalSeconds: 60,
    priority: "high", active: true, alertCount: 1, lastStatus: "closed", nextCheckAt: 0 };
  bot.store.data.monitors.push(monitor);
  await bot.runCheck(monitor);
  assert.equal(calls.filter((call) => call.url.endsWith("/sendMessage")).length, 1);
  await bot.runCheck(monitor);
  assert.equal(calls.filter((call) => call.url.endsWith("/sendMessage")).length, 1);
});
