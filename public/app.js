const $ = (id) => document.getElementById(id);

function interval(seconds) {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function relative(value) {
  if (!value) return "Never checked";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function monitorCard(monitor) {
  const article = document.createElement("article");
  article.className = "monitor";
  const status = monitor.active ? monitor.status : "paused";
  article.innerHTML = `
    <div class="status ${status}"></div>
    <div class="monitor-copy">
      <strong></strong>
      <small>${status === "open" ? "Booking open" : status === "closed" ? "Not open yet" : status === "paused" ? "Paused" : "Waiting for check"}</small>
    </div>
    <div class="meta"><span>${monitor.priority} priority</span><span>Every ${interval(monitor.intervalSeconds)}</span><span>${relative(monitor.lastCheckedAt)}</span></div>`;
  article.querySelector("strong").textContent = monitor.name || "BookMyShow movie";
  if (monitor.lastError) article.title = monitor.lastError;
  return article;
}

async function refresh() {
  try {
    const response = await fetch("/api/dashboard", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    $("heartbeat").textContent = data.heartbeat;
    $("updated").textContent = `Healthy · ${new Date(data.time).toLocaleString()}`;
    $("total").textContent = data.summary.total;
    $("active").textContent = data.summary.active;
    $("open").textContent = data.summary.open;
    $("storage").textContent = data.storage === "postgres" ? "Database" : "Local";
    $("botState").textContent = data.bot === "connected" ? "Telegram connected" : "Bot not configured";
    $("botState").className = `tag ${data.bot === "connected" ? "good" : "warn"}`;
    const list = $("monitors"); list.replaceChildren();
    if (!data.monitors.length) list.innerHTML = '<p class="empty">No monitors configured. Add one from Telegram with <code>/add URL 1m high</code>.</p>';
    else data.monitors.forEach((monitor) => list.append(monitorCard(monitor)));
  } catch (error) {
    $("updated").textContent = "Service connection failed — retrying";
    $("botState").textContent = "Offline"; $("botState").className = "tag bad";
  }
}

refresh();
setInterval(refresh, 30_000);
