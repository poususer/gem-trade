import http from "node:http";
import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { WebSocketServer } from "ws";
import { createGame, play, view } from "./game.js";
import {
  applyModelConfig,
  decide,
  defaultProfile,
  getModelConfigView,
  getProvidersView,
  isProfileUsable,
  refreshModels,
  strategies,
} from "./models.js";
import { handleModelConfigApi } from "./config-api.js";
const root = resolve("dist"),
  rooms = new Map(),
  port = Number(process.env.PORT || process.env.GAME_PORT || 8080);

const server = http.createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://game").pathname);
    if (path.startsWith("/api/")) {
      await handleModelConfigApi(req, res, path, {
        getModelConfigView,
        applyModelConfig,
        refreshModels,
        broadcastAll,
      });
      return;
    }
    const file = resolve(root, "." + (path === "/" ? "/index.html" : path));
    if (!file.startsWith(root + sep) || !statSync(file).isFile()) throw Error();
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript",
      ".css": "text/css",
      ".webp": "image/webp",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".jpg": "image/jpeg",
    };
    res.writeHead(200, {
      "Content-Type": mime[extname(file)] || "application/octet-stream",
    });
    createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  } catch {
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(404);
      res.end();
    }
  }
});
const sockets = new WebSocketServer({
  server,
  path: "/room",
  maxPayload: 8192,
});
const send = (ws, data) => {
  if (ws?.readyState === 1) ws.send(JSON.stringify(data));
};
function broadcast(r) {
  r.seats.forEach((s, me) =>
    send(s.ws, {
      event: "state",
      code: r.code,
      inviteOrigin: process.env.INVITE_ORIGIN || "",
      me,
      host: r.host,
      busy: r.busy,
      error: r.error,
      orders: r.orders,
      providers: getProvidersView(),
      strategies,
      seats: r.seats.map(({ name, ws, bot, away, profile }) => ({
        name,
        online: !!ws,
        bot,
        away,
        profile,
      })),
      game: r.game && view(r.game, me),
    }),
  );
}
function broadcastAll() {
  for (const room of rooms.values()) broadcast(room);
}
function tick(r) {
  clearTimeout(r.timer);
  if (!r.game || r.game.done || r.busy || r.error || !r.seats.some((s) => s.ws))
    return;
  const i = r.game.turn,
    s = r.seats[i];
  if (!s.bot && !s.away && s.ws) return;
  if (!s.bot && !s.away) {
    const wait = (s.deadline ??= Date.now() + 60000) - Date.now();
    if (wait > 0) {
      r.timer = setTimeout(() => tick(r), wait);
      return;
    }
    s.away = true;
  }
  if (!s.profile.provider) {
    broadcast(r);
    return;
  }
  r.busy = true;
  broadcast(r);
  const seq = r.game.seq;
  decide(r.game, i, s.profile)
    .then((id) => {
      if (r.game.seq === seq) play(r.game, id);
    })
    .catch((e) => {
      r.error =
        "模型行动暂停：" + (e.name === "TimeoutError" ? "请求超时" : e.message);
    })
    .finally(() => {
      r.busy = false;
      if (
        !s.bot &&
        s.ws &&
        s.returning &&
        (r.game.turn !== i || r.game.done || r.error)
      ) {
        s.away = false;
        s.returning = false;
        r.error = "";
      }
      broadcast(r);
      r.timer = setTimeout(() => tick(r), 400);
    });
}
function seat() {
  return {
    name: "空席",
    profile: defaultProfile(),
    ws: null,
    token: null,
    bot: false,
    away: false,
    deadline: null,
  };
}
function bind(ws, r, i) {
  const s = r.seats[i],
    old = s.ws;
  s.ws = ws;
  ws.room = r;
  ws.seat = i;
  if (old && old !== ws) {
    send(old, { event: "replaced" });
    old.close();
  }
  s.deadline = null;
  if (r.busy && r.game?.turn === i) s.returning = true;
  else {
    s.away = false;
    if (r.game?.turn === i) r.error = "";
  }
  send(ws, { event: "joined", code: r.code, token: s.token });
  broadcast(r);
  tick(r);
}
sockets.on("connection", (ws, req) => {
  if (
    req.headers.origin &&
    !["http://" + req.headers.host, "https://" + req.headers.host].includes(
      req.headers.origin,
    )
  ) {
    ws.close();
    return;
  }
  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
  ws.on("error", () => ws.terminate());
  ws.on("message", (raw) => {
    try {
      const m = JSON.parse(raw),
        r = ws.room;
      if (!r) {
        let room, i;
        if (m.type === "create") {
          const code = randomBytes(5).toString("hex").toUpperCase();
          room = {
            code,
            seats: Array.from({ length: 4 }, seat),
            host: 0,
            orders: false,
            error: "",
            busy: false,
            game: null,
            emptySince: null,
          };
          rooms.set(code, room);
          i = 0;
        } else {
          room = rooms.get(String(m.code).toUpperCase());
          if (!room) throw Error("房间不存在或已关闭");
          i = room.seats.findIndex((s) => s.token && s.token === m.token);
          if (i >= 0) {
            bind(ws, room, i);
            return;
          }
          if (m.type === "resume") throw Error("席位已失效");
          if (m.type !== "join" || room.game) throw Error("房间已开局");
          i = room.seats.findIndex((s) => !s.token);
          if (i < 0) throw Error("席位已满");
        }
        const s = room.seats[i];
        s.name = String(m.name || "玩家").slice(0, 16);
        s.token = randomBytes(24).toString("hex");
        bind(ws, room, i);
        return;
      }
      const i = ws.seat,
        s = r.seats[i];
      if (s.ws !== ws) throw Error("席位已重连");
      if (m.type === "leave" && !r.game) {
        r.seats[i] = seat();
        ws.room = null;
        if (r.host === i) r.host = r.seats.findIndex((x) => x.token);
        broadcast(r);
        if (r.host < 0) rooms.delete(r.code);
        ws.close();
        return;
      }
      if (m.type === "settings" && !r.game && i === r.host) {
        const dest = r.seats[m.seat],
          viewProviders = getProvidersView(),
          provider = String(m.provider || "");
        if (
          !dest ||
          !(Object.hasOwn(viewProviders, provider) || provider === "") ||
          !strategies.includes(m.strategy)
        )
          throw Error("设置无效");
        dest.profile = {
          provider,
          strategy: m.strategy,
          model: provider
            ? String(m.model || "").slice(0, 120) ||
              viewProviders[provider].model
            : "",
        };
        r.orders = !!m.orders;
      } else if (m.type === "start" && !r.game && i === r.host) {
        if (r.seats.some((s) => !s.token && !isProfileUsable(s.profile)))
          throw Error("请为每个空席选择可用模型");
        r.seats.forEach((s, i) => {
          if (!s.token) {
            s.bot = true;
            s.name = ["玛瑙", "青玉", "月石", "琥珀"][i] + "商人";
          }
        });
        r.game = createGame(r.orders);
      } else if (
        m.type === "act" &&
        r.game &&
        !r.busy &&
        r.game.turn === i &&
        !s.away &&
        m.seq === r.game.seq
      ) {
        play(r.game, m.id);
      } else if (m.type === "away" && r.game && !r.game.done) {
        s.away = true;
      } else if (m.type === "back") {
        if (r.busy && r.game.turn === i) s.returning = true;
        else {
          s.away = false;
          if (r.game?.turn === i) r.error = "";
        }
      } else if (m.type === "retry" && r.error) {
        r.error = "";
      } else throw Error("当前无法执行该操作");
      broadcast(r);
      tick(r);
    } catch (e) {
      send(ws, { event: "error", message: e.message });
    }
  });
  ws.on("close", () => {
    const r = ws.room,
      s = r?.seats[ws.seat];
    if (s?.ws !== ws) return;
    s.ws = null;
    s.deadline = null;
    r.emptySince = Date.now();
    broadcast(r);
    tick(r);
  });
});
setInterval(() => {
  for (const ws of sockets.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    ws.ping();
  }
  for (const [id, r] of rooms)
    if (!r.seats.some((s) => s.ws) && Date.now() - r.emptySince > 3600000) {
      clearTimeout(r.timer);
      rooms.delete(id);
    }
}, 15000).unref();
await refreshModels();
setInterval(() => refreshModels("ollama").catch(() => {}), 60000).unref();
setInterval(() => refreshModels("bailian").catch(() => {}), 300000).unref();
server.listen(port, "0.0.0.0", () =>
  console.log("Gem Atelier listening on " + port),
);
