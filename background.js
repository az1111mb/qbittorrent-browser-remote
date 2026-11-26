// background.js — MV3 service worker (module).
// ТОЛЬКО обработчики событий. Нет таймеров, нет глобальных кэшей, нет постоянных
// соединений — воркер просыпается на событие, делает дело и засыпает.

import { requestHost } from "./native.js";
import { addMagnet, addTorrentFile, addUrl, REQ_TIMEOUT_MS } from "./qbt.js";

const MENU_ID = "add-to-qbt-remote";

chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

function createMenu() {
  chrome.contextMenus.removeAll(() => {
    // Пункт на ЛЮБОЙ ссылке (не только magnet): трекеры отдают .torrent по http.
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Добавить в qbt-remote (qBittorrent)",
      contexts: ["link"]
    });
  });
}

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId !== MENU_ID) return;
  const url = (info.linkUrl || "").trim();
  if (!url) { notify("Нет ссылки", "Кликни правой кнопкой по ссылке."); return; }
  // onClicked — это user gesture, можно запрашивать optional-права внутри.
  route(url);
});

async function route(url) {
  const network = await requestHost("network");
  if (!network.ok) {
    notify("сервер недоступен", network.error);
    return;
  }

  if (url.startsWith("magnet:")) {
    notify("Отправляю magnet…", magnetName(url));
    report(await addMagnet(url), magnetName(url));
    return;
  }
  if (/^https?:/i.test(url)) {
    notify("Качаю .torrent…", hostOf(url));
    report(await handleHttp(url), fileNameFromUrl(url));
    return;
  }
  notify("Не поддерживается", "Это не magnet и не http-ссылка.");
}

// http(s)-ссылка: пытаемся скачать .torrent В БРАУЗЕРЕ (с твоими куками трекера),
// затем отправить файлом. Если не вышло — просим qBittorrent скачать самому (addUrl).
async function handleHttp(url) {
  const origin = originPattern(url);
  const granted = await chrome.permissions.contains({ origins: [origin] });
  if (granted) {
    const dl = await downloadTorrent(url);
    if (dl.ok) {
      return sendToIke(() => addTorrentFile(dl.blob, dl.filename));
    }
    // не .torrent или не скачалось — пробуем как magnet-редирект
    if (dl.magnet) return sendToIke(() => addMagnet(dl.magnet));
    // иначе фолбэк на серверное скачивание (качает сам qBittorrent)
    return sendToIke(async () => tagServerFallback(await addUrl(url)));
  }
  // доступ не дали — пусть qBittorrent сам качает по URL
  return sendToIke(async () => tagServerFallback(await addUrl(url)));
}

async function sendToIke(send) {
  const network = await requestHost("network");
  return network.ok ? send() : network;
}

// addUrl: qBittorrent может ответить "Ok." даже если URL не ведёт на валидный torrent
// (он качает асинхронно). Поэтому успех помечаем как "отправлено серверу" — не гарантия.
function tagServerFallback(res) {
  if (res && res.ok) return { ok: true, softSuccess: true };
  return res;
}

// Скачать содержимое ссылки и определить что это: .torrent, или страница с magnet.
async function downloadTorrent(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const r = await fetch(url, { credentials: "include", signal: ctrl.signal });
    if (!r.ok) return { ok: false };
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    // .torrent по content-type или по расширению URL
    if (ct.includes("application/x-bittorrent") || /\.torrent(\?|$)/i.test(url)) {
      const blob = await r.blob();
      if (await looksLikeTorrent(blob)) return { ok: true, blob, filename: fileNameFromUrl(url) };
      // по URL думали .torrent, но содержимое не bencode (напр. HTML-заглушка) —
      // попробуем вытащить magnet из тела как из HTML
      const txt = await blob.text().catch(() => "");
      const mm = txt.match(/magnet:\?[^"'<>\s]+/i);
      if (mm) return { ok: false, magnet: mm[0] };
      return { ok: false };
    }
    // возможно content-disposition c filename=*.torrent
    const cd = r.headers.get("content-disposition") || "";
    if (/\.torrent/i.test(cd)) {
      const blob = await r.blob();
      if (await looksLikeTorrent(blob)) {
        const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
        return { ok: true, blob, filename: m ? decodeURIComponent(m[1]) : fileNameFromUrl(url) };
      }
      return { ok: false };
    }
    // если это HTML-страница — поищем в ней magnet-ссылку
    if (ct.includes("text/html")) {
      const html = await r.text();
      const mm = html.match(/magnet:\?[^"'<>\s]+/i);
      if (mm) return { ok: false, magnet: mm[0] };
    }
    return { ok: false };
  } catch (_) {
    return { ok: false };
  } finally {
    clearTimeout(t);
  }
}

function report(res, name) {
  if (res && res.ok) {
    if (res.softSuccess) notify("Отправлено на qbt-remote", "qBittorrent качает по ссылке — проверь панель.");
    else notify("Добавлено в qbt-remote ✓", name || "");
  } else {
    notify("Не удалось добавить", (res && res.error) || "неизвестная ошибка");
  }
}

function magnetName(magnet) {
  const m = magnet.match(/[?&]dn=([^&]+)/);
  if (m) { try { return decodeURIComponent(m[1].replace(/\+/g, " ")); } catch { return m[1]; } }
  return "magnet-ссылка";
}

function fileNameFromUrl(url) {
  try {
    const p = new URL(url).pathname;
    const base = decodeURIComponent(p.split("/").pop() || "");
    if (base && /\.torrent$/i.test(base)) return base;
  } catch (_) {}
  return "download.torrent";
}

function hostOf(url) { try { return new URL(url).host; } catch (_) { return url.slice(0, 40); } }

// .torrent-файл — bencode-словарь: первый байт 'd' (0x64). Дёшево отсекает HTML/заглушки.
async function looksLikeTorrent(blob) {
  try {
    const head = await blob.slice(0, 1).arrayBuffer();
    return new Uint8Array(head)[0] === 0x64; // 'd'
  } catch (_) { return false; }
}

function originPattern(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.hostname}/*`;
}

function notify(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: "icon128.png",
    title,
    message: message || "",
    priority: 1
  });
}
