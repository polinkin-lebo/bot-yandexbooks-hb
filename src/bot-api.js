export class BotError extends Error {
  constructor(method, payload) {
    super(`BOT_API_${payload.error_code || "INVALID_RESPONSE"}`);
    this.code = payload.error_code;
    this.retryAfter = payload.parameters?.retry_after;
    this.method = method;
    this.description = payload.description || "";
  }
}
export class BotAPI {
  constructor(token) { this.token = token; }
  async call(method, params = {}) {
    let payload;
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(12000),
      });
      payload = await response.json();
    } catch { throw new Error("BOT_RESPONSE_UNCERTAIN"); }
    if (!payload.ok) throw new BotError(method, payload);
    return payload.result;
  }
  send(userId, text, keyboard, entities) {
    return this.call("sendMessage", { chat_id: userId, text, ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}), ...(entities ? { entities } : {}) });
  }
  async sticker(userId, bytes, name = "portrait") {
    const form = new FormData();
    form.set("chat_id", String(userId));
    form.set("sticker", new Blob([bytes], { type: "image/webp" }), `${name}.webp`);
    let payload;
    try {
      const response = await fetch(`https://api.telegram.org/bot${this.token}/sendSticker`, { method: "POST", body: form, signal: AbortSignal.timeout(12000) });
      payload = await response.json();
    } catch { throw new Error("BOT_RESPONSE_UNCERTAIN"); }
    if (!payload.ok) throw new BotError("sendSticker", payload);
    if (!payload.result?.sticker) throw new Error("PORTRAIT_NOT_RECOGNIZED");
    return payload.result;
  }
}
