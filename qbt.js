import { WEBUI_URL } from "./config.js";
// qbt.js — общий минимальный API-клиент qBittorrent (LAN).
// Без глобального состояния и таймеров: всё живёт только внутри вызова,
// чтобы MV3 service worker мог свободно засыпать (ноль утечек памяти).

const DEFAULTS = {
  username: "admin",
  password: ""   // пароль задаётся пользователем в настройках popup, не хардкодится
};

// Таймаут одного запроса — чтобы не зависать, когда qbt-remote недоступен.
const REQ_TIMEOUT_MS = 8000;

async function getSettings() {
  const s = await chrome.storage.local.get("settings");
  return Object.assign({}, DEFAULTS, s.settings || {});
}

async function setSettings(patch) {
  const cur = await getSettings();
  const next = Object.assign({}, cur, patch);
  await chrome.storage.local.set({ settings: next });
  return next;
}

function baseUrl() {
  return WEBUI_URL;
}

// fetch с таймаутом через AbortController (не висит).
async function timedFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({ signal: ctrl.signal }, opts));
  } finally {
    clearTimeout(t);
  }
}

// Логин: возвращает true/false. Cookie SID браузер хранит сам для origin.
async function login(s) {
  const body = new URLSearchParams();
  body.append("username", s.username);
  body.append("password", s.password);
  const r = await timedFetch(`${baseUrl()}/api/v2/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    credentials: "include"
  });
  return r.status === 204 || (r.ok && /^ok\.?$/i.test((await r.text()).trim()));
}

// Проверка связи + версия (для popup-индикатора). Логинится при необходимости.
async function ping() {
  const s = await getSettings();
  try {
    let r = await timedFetch(`${baseUrl()}/api/v2/app/version`, { credentials: "include" });
    if (r.status === 403) {
      if (!(await login(s))) return { ok: false, error: "auth" };
      r = await timedFetch(`${baseUrl()}/api/v2/app/version`, { credentials: "include" });
    }
    if (r.status === 403) return { ok: false, error: "auth" };
    if (r.ok) return { ok: true, version: (await r.text()).trim() };
    return { ok: false, error: "HTTP " + r.status };
  } catch (e) {
    // таймаут/обрыв/недоступный хост — не роняем вызывающий код
    return { ok: false, error: e.name === "AbortError" ? "таймаут" : "нет связи" };
  }
}

// Разбор ответа /torrents/add (общий для magnet и файла).
async function parseAddResponse(r) {
  if (r.ok) {
    const text = (await r.text()).trim();
    // qBittorrent v5.2 отвечает JSON: {"success_count":1,"failure_count":0,...}
    // Старые версии отвечали текстом "Ok." / "Fails.".
    try {
      const j = JSON.parse(text);
      if (typeof j.success_count === "number") {
        if (j.success_count > 0) return { ok: true };
        return { ok: false, error: "qBittorrent отклонил (дубликат или битая ссылка)" };
      }
    } catch (_) { /* не JSON — старый текстовый формат */ }
    if (/^ok\.?$/i.test(text)) return { ok: true };
    if (/^fails/i.test(text)) return { ok: false, error: "qBittorrent отклонил" };
    return { ok: false, error: "непонятный ответ qBittorrent: " + (text.slice(0, 60) || "пусто") };
  }
  if (r.status === 409) return { ok: false, error: "Уже добавлено ранее (дубликат)." };
  return { ok: false, error: "HTTP " + r.status };
}

// Общий POST на /torrents/add с автологином при 403 (одна повторная попытка, без циклов).
// buildBody() должна возвращать { body, headers } для fetch.
async function submitAdd(buildBody) {
  const s = await getSettings();
  const doAdd = () => {
    const { body, headers } = buildBody();
    return timedFetch(`${baseUrl()}/api/v2/torrents/add`, {
      method: "POST", body, headers, credentials: "include"
    });
  };
  try {
    let r = await doAdd();
    if (r.status === 403) {
      if (!(await login(s))) return { ok: false, error: "Не удалось авторизоваться (логин/пароль?)" };
      r = await doAdd();
    }
    return await parseAddResponse(r);
  } catch (e) {
    if (e.name === "AbortError") return { ok: false, error: "qbt-remote не отвечает (таймаут). Включён и в сети?" };
    return { ok: false, error: "нет связи: " + (e.message || e.name) };
  }
}

// Добавить magnet-ссылку.
async function addMagnet(magnet) {
  return submitAdd(() => ({
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ urls: magnet }).toString()
  }));
}

// Добавить .torrent файлом (Blob), который браузер уже скачал (с куками трекера).
async function addTorrentFile(blob, filename) {
  return submitAdd(() => {
    const fd = new FormData();
    // имя поля "torrents" — обязательно для qBittorrent API
    fd.append("torrents", blob, filename || "file.torrent");
    return { headers: undefined, body: fd }; // FormData сам ставит boundary
  });
}

// Попросить qBittorrent самому скачать .torrent по URL (urls=<http-url>).
// Используется как фолбэк, когда скачать в браузере не вышло.
async function addUrl(url) {
  return submitAdd(() => ({
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ urls: url }).toString()
  }));
}

// Выключить qBittorrent на qbt-remote (POST /api/v2/app/shutdown).
// Чтобы не выдавать ЛОЖНЫЙ успех при недоступном хосте: сперва ping.
// - связи не было изначально → честная ошибка (ничего не выключали);
// - связь была и оборвалась на самом shutdown → это и есть признак успеха.
async function shutdownApp() {
  const s = await getSettings();

  // 1) Проверяем, что связь ЕСТЬ (и заодно логинимся). Иначе — не врём про успех.
  const pre = await ping();
  if (!pre.ok) {
    return { ok: false, error: pre.error === "auth"
      ? "Неверный логин/пароль — не выключали."
      : "Нет связи с qbt-remote — не выключали." };
  }

  // 2) Шлём shutdown. Связь только что была подтверждена.
  const doShutdown = () => timedFetch(`${baseUrl()}/api/v2/app/shutdown`, {
    method: "POST", credentials: "include"
  });
  try {
    let r = await doShutdown();
    if (r.status === 403) {
      if (!(await login(s))) return { ok: false, error: "Не удалось авторизоваться (логин/пароль?)" };
      r = await doShutdown();
    }
    if (r.ok) return { ok: true };
    return { ok: false, error: "HTTP " + r.status };
  } catch (e) {
    // таймаут — не знаем, выключился ли; честно сообщаем
    if (e.name === "AbortError") return { ok: false, error: "нет ответа (таймаут) — проверь панель." };
    // связь БЫЛА (ping выше прошёл), а на shutdown оборвалась → qbt закрылся = успех
    return { ok: true, note: "соединение закрыто (qBittorrent завершился)" };
  }
}

export { DEFAULTS, getSettings, setSettings, baseUrl, login, ping, addMagnet, addTorrentFile, addUrl, shutdownApp, REQ_TIMEOUT_MS };
