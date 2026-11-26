import { getSettings, setSettings, baseUrl, shutdownApp } from "./qbt.js";
import { requestHost } from "./native.js";

const $ = (id) => document.getElementById(id);
const power = $("power");
const openWebui = $("openWebui");
let running = null;
let confirmTimer;

function show(status, message) {
  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  running = status.ok ? status.running : null;
  power.disabled = running === null;
  openWebui.disabled = running !== true;
  power.className = running ? "danger" : "ghost";
  power.textContent = running === null ? "Питание qBittorrent"
    : running ? "Выключить qBittorrent" : "Включить qBittorrent";
  $("dot").className = "dot" + (running === null ? "" : running ? " ok" : " bad");
  const label = running === null ? status.error : running ? "qBittorrent включён" : "qBittorrent выключен";
  $("status").textContent = message ? label + " · " + message : label;
}

async function refresh(message) {
  show(await requestHost("status"), message);
}

openWebui.addEventListener("click", async () => {
  const network = await requestHost("network");
  if (!network.ok) {
    show(network);
    return;
  }
  await chrome.tabs.create({ url: baseUrl() + "/" });
  window.close();
});

power.addEventListener("click", async () => {
  if (running === null) return;
  const stop = running;
  if (stop && !confirmTimer) {
    power.textContent = "Подтвердить выключение";
    confirmTimer = setTimeout(() => {
      confirmTimer = undefined;
      power.textContent = "Выключить qBittorrent";
    }, 4000);
    return;
  }

  clearTimeout(confirmTimer);
  confirmTimer = undefined;
  power.disabled = true;
  openWebui.disabled = true;
  $("status").textContent = stop ? "Выключаю…" : "Включаю…";
  if (!stop) {
    const result = await requestHost("start");
    if (result.ok) show(result);
    else await refresh(result.error);
    return;
  }

  const network = await requestHost("network");
  if (!network.ok) {
    show(network);
    return;
  }
  const result = await shutdownApp();
  if (result.ok) await new Promise((resolve) => setTimeout(resolve, 700));
  await refresh(result.ok ? undefined : result.error);
});

$("save").addEventListener("click", async () => {
  const patch = { username: $("username").value.trim() || "admin" };
  if ($("password").value) patch.password = $("password").value;
  await setSettings(patch);
  $("password").value = "";
  $("password").placeholder = "•••••• (сохранён)";
  $("saveMsg").textContent = "Сохранено.";
});

$("allowTracker").addEventListener("click", async () => {
  const message = $("trackerMsg");
  let url;
  try {
    url = new URL($("tracker").value);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error();
  } catch {
    message.textContent = "Введите адрес трекера с https:// или http://.";
    return;
  }
  try {
    const granted = await chrome.permissions.request({
      origins: [`${url.protocol}//${url.hostname}/*`]
    });
    message.textContent = granted ? "Доступ сохранён." : "Доступ не предоставлен.";
  } catch (error) {
    message.textContent = error.message;
  }
});

getSettings().then((settings) => {
  $("username").value = settings.username;
  $("password").placeholder = settings.password ? "•••••• (сохранён)" : "Введите пароль";
});
refresh();
