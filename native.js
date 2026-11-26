const HOST = "com.example.qbt_remote";

export async function requestHost(action) {
  try {
    return await chrome.runtime.sendNativeMessage(HOST, { action });
  } catch (error) {
    return { ok: false, error: "Помощник Chrome недоступен. " + error.message };
  }
}
