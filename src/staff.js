// Staff is accessed exclusively through the corporate MCP gateway.
// Credentials live in Worker secrets, never in the roster or Git repository.
export function parseLiteral(text) {
  try { return JSON.parse(text); } catch { /* MCP may return Python literals. */ }
  let at = 0;
  const ws = () => { while (/\s/.test(text[at] || "") && at < text.length) at++; };
  const value = () => {
    ws(); const c = text[at++];
    if (c === "'" || c === '"') {
      let result = "";
      while (at < text.length) {
        const ch = text[at++]; if (ch === c) return result;
        if (ch !== "\\") { result += ch; continue; }
        const escape = text[at++], map = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };
        if (escape === "u") { const hex = text.slice(at, at + 4); if (!/^[0-9a-f]{4}$/i.test(hex)) throw Error("STAFF_LITERAL"); result += String.fromCharCode(parseInt(hex, 16)); at += 4; }
        else if (escape in map) result += map[escape]; else throw Error("STAFF_LITERAL_ESCAPE");
      }
      throw Error("STAFF_LITERAL_STRING");
    }
    if (c === "[" || c === "{") {
      const result = c === "[" ? [] : Object.create(null), end = c === "[" ? "]" : "}"; ws();
      while (text[at] !== end) {
        const item = value(); ws();
        if (c === "{") { if (typeof item !== "string" || text[at++] !== ":") throw Error("STAFF_LITERAL_KEY"); result[item] = value(); }
        else result.push(item);
        ws(); if (text[at] !== ",") break; at++; ws();
      }
      if (text[at++] !== end) throw Error("STAFF_LITERAL_END"); return result;
    }
    at--; const token = /^(None|True|False|-?\d+(?:\.\d+)?)/.exec(text.slice(at));
    if (!token) throw Error("STAFF_LITERAL_VALUE"); at += token[0].length;
    return token[0] === "None" ? null : token[0] === "True" ? true : token[0] === "False" ? false : Number(token[0]);
  };
  const result = value(); ws(); if (at !== text.length) throw Error("STAFF_LITERAL_TRAILING"); return result;
}
export async function staffCall(token, search_by, fetcher = fetch) {
  if (!token) throw Error("STAFF_ACCESS_NOT_CONFIGURED");
  const response = await fetcher("https://mcp.yandex.net/ws?servers=staff_api_mcp", { headers: { Upgrade: "websocket", Authorization: `OAuth ${token}` }, signal: AbortSignal.timeout(15000) });
  const socket = response.webSocket;
  if (!socket) throw Error(`STAFF_GATEWAY_${response.status}`);
  socket.accept();
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("STAFF_TIMEOUT")), 20000);
      socket.addEventListener("message", e => {
        try {
          const reply = JSON.parse(e.data); if (reply.id !== 1) return;
          clearTimeout(timer); if (reply.error || reply.result?.isError) return reject(Error("STAFF_MCP_REJECTED"));
          resolve(parseLiteral(reply.result.content.find(c => c.type === "text").text));
        } catch { clearTimeout(timer); reject(Error("STAFF_INVALID_RESPONSE")); }
      });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(Error("STAFF_CONNECTION_FAILED")); });
      socket.addEventListener("close", () => { clearTimeout(timer); reject(Error("STAFF_CONNECTION_CLOSED")); });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "person-full-info", arguments: { search_by, fields_to_return: "login,name,official.is_dismissed,personal.birthday,personal.gender,telegram_accounts" } } }));
    });
  } finally { socket.close(); }
}
export async function fetchStaffRoster(token, call = staffCall, branch = "test-department") {
  if (!/^[a-zA-Z0-9_-]+$/.test(branch)) throw Error("STAFF_INVALID_BRANCH");
  const people = new Map(); let expected;
  for (let page = 1; page <= 100; page++) {
    const result = await call(token, { _query: `department_group.department.url=="${branch}" or department_group.ancestors.department.url=="${branch}"`, "official.is_dismissed": false, "official.is_robot": false, _page: page });
    if (!Array.isArray(result.result) || result.page !== page || !Number.isInteger(result.total) || result.total < 1 || !Number.isInteger(result.pages)) throw Error("STAFF_INCOMPLETE_SNAPSHOT");
    if (expected !== undefined && expected !== result.total) throw Error("STAFF_SNAPSHOT_CHANGED"); expected = result.total;
    for (const row of result.result) { if (!row.login || people.has(row.login) || row.official?.is_dismissed) throw Error("STAFF_INVALID_PERSON"); people.set(row.login, row); }
    if (page === result.pages) { if (people.size !== expected) throw Error("STAFF_INCOMPLETE_SNAPSHOT"); return [...people.values()]; }
  }
  throw Error("STAFF_TOO_MANY_PAGES");
}
export function mondaySlot(now = new Date()) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Moscow", hour: "2-digit", hourCycle: "h23" }).format(now));
  const date = new Date(`${today}T00:00:00Z`), weekday = date.getUTCDay();
  const days = (weekday + 6) % 7 + (weekday === 1 && hour < 9 ? 7 : 0);
  return new Date(date.getTime() - days * 86400000).toISOString().slice(0, 10);
}

export async function probeStaffNetwork(env = {}) {
  let network, customCA;
  try { const response = await fetch("https://mcp.yandex.net/", { signal: AbortSignal.timeout(7000) }); network = { reachable: true, httpStatus: response.status }; }
  catch (error) { network = { reachable: false, type: error.name, detail: String(error.message).slice(0, 160) }; }
  try { const { createSecureContext } = await import("node:tls"); createSecureContext({ ca: "PUBLIC_CA_PROBE" }); customCA = { accepted: true }; }
  catch (error) { customCA = { accepted: false, code: error.code, detail: String(error.message).slice(0, 160) }; }
  const direct = await Promise.all(["mcp.yandex.net", "5.255.240.113"].map(async host => {
    const { connect } = await import("node:tls");
    return new Promise(resolve => {
      let socket; const done = result => { clearTimeout(timer); socket?.destroy(); resolve({ host, ...result }); };
      const timer = setTimeout(() => done({ connected: false, error: "TIMEOUT" }), 7000);
      try {
        socket = connect({ host, port: 443, servername: "mcp.yandex.net", ...(env.STAFF_CA_BUNDLE ? { ca: env.STAFF_CA_BUNDLE } : {}) }, () => done({ connected: true, authorized: socket.authorized }));
        socket.on("error", error => done({ connected: false, error: error.code || error.name, detail: String(error.message).slice(0, 160) }));
      } catch (error) { done({ connected: false, error: error.code || error.name, detail: String(error.message).slice(0, 160) }); }
    });
  }));
  return { network, customCA, caConfigured: Boolean(env.STAFF_CA_BUNDLE), direct };
}
