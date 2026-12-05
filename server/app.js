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
  getRescueModels,
  isProfileUsable,
  redactModelError,
  refreshModels,
  resolveModel,
  strategies,
} from "./models.js";
import { decideByRules, ruleBot } from "./rule-bot.js";
import { handleModelConfigApi } from "./config-api.js";
const root = resolve("dist"),
  rooms = new Map(),
  port = Number(process.env.PORT || process.env.GAME_PORT || 8080);

function timeoutSetting(name, fallback) {
  const value = Number(process.env[name] || fallback);
  return Number.isInteger(value) && value >= 0 && value <= 2 ** 31 - 1
    ? value
    : fallback;
}
const hostGraceMs = timeoutSetting("HOST_RECONNECT_GRACE_MS", 15000);
const awayGraceMs = timeoutSetting("PLAYER_RECONNECT_GRACE_MS", 60000);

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
  const providers = getProvidersView();
  const rescueModels = r.aiFault ? getRescueModels() : [];
  r.seats.forEach((s, me) =>
    send(s.ws, {
      event: "state",
      code: r.code,
      inviteOrigin: process.env.INVITE_ORIGIN || "",
      me,
      host: r.host,
      busy: Boolean(r.inference),
      hostTransfer: r.hostTransfer,
      hostNotice: r.hostNotice,
      aiFault: r.aiFault,
      waitingSeat: waitingSeat(r),
      rescueModels,
      orders: r.orders,
      providers,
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

function clearHostTransfer(r) {
  clearTimeout(r.hostTimer);
  r.hostTransfer = null;
}

function handOffHost(r) {
  clearHostTransfer(r);
  const next = r.seats.findIndex((s) => !s.bot && s.ws?.readyState === 1);
  r.hostGraceExpired = next < 0;
  if (next >= 0) {
    r.host = next;
    r.hostNotice = `${r.seats[next].name} 已接任房主`;
  }
}

function scheduleHostTransfer(r) {
  r.hostNotice = "";
  r.hostGraceExpired = false;
  r.hostTransfer = { pending: true, deadlineAt: Date.now() + hostGraceMs, fromSeat: r.host };
  r.hostTimer = setTimeout(() => {
    handOffHost(r);
    broadcast(r);
  }, hostGraceMs);
}

function waitingSeat(r) {
  if (!r.game || r.game.done || r.aiFault || r.inference) return null;
  const s = r.seats[r.game.turn];
  return !s.bot && !s.ws && !s.profile.provider ? r.game.turn : null;
}

function playRuleTurn(r) {
  const seat = r.game.turn;
  do {
    play(r.game, decideByRules(r.game));
  } while (!r.game.done && r.game.turn === seat);
  r.aiFault = null;
  broadcast(r);
  r.timer = setTimeout(() => tick(r), 400);
}

function runInference(r, profile, attempts = 0) {
  const { seq, turn: seatIndex } = r.game;
  const inference = { seatIndex, controller: new AbortController() };
  const active = () => r.inference === inference && r.game.seq === seq;
  const model = resolveModel(profile);
  r.inference = inference;
  broadcast(r);
  decide(r.game, seatIndex, { ...profile, model }, inference.controller.signal)
    .then((id) => {
      if (!active()) return;
      play(r.game, id);
      r.aiFault = null;
    })
    .catch((error) => {
      if (!active()) return;
      r.aiFault = {
        seatIndex, seq, provider: profile.provider, model,
        message: error.name === "TimeoutError" ? "请求超时" : redactModelError(error.message),
        failedAt: Date.now(), attempts: attempts + 1, retrying: false,
      };
    })
    .finally(() => {
      if (r.inference !== inference) return;
      r.inference = null;
      broadcast(r);
      r.timer = setTimeout(() => tick(r), 400);
    });
}

function tick(r) {
  clearTimeout(r.timer);
  if (!r.game || r.game.done || r.inference || r.aiFault || !r.seats.some((s) => s.ws))
    return;
  const s = r.seats[r.game.turn];
  if (!s.bot && !s.away && s.ws) return;
  if (!s.bot && !s.away) {
    if (!s.profile.provider) return;
    const wait = s.deadline - Date.now();
    if (wait > 0) {
      r.timer = setTimeout(() => tick(r), wait);
      return;
    }
    s.away = true;
  }
  if (!s.profile.provider || s.profile.provider === ruleBot.provider) playRuleTurn(r);
  else runInference(r, s.profile);
}

function reclaimSeat(r, i) {
  const s = r.seats[i];
  s.deadline = null;
  s.away = false;
  if (r.inference?.seatIndex === i) {
    r.inference.controller.abort();
    r.inference = null;
  }
  if (r.aiFault?.seatIndex === i) r.aiFault = null;
}

function rescue(r, i, m) {
  const fault = r.aiFault;
  if (
    i !== r.host || !r.game || r.game.done || r.inference ||
    m.seq !== r.game.seq || m.seat !== r.game.turn ||
    (fault ? fault.seq !== m.seq || fault.seatIndex !== m.seat
      : waitingSeat(r) !== m.seat || m.mode !== "ruleTurn")
  ) throw Error("当前席位无法救援，或操作已过期");

  const s = r.seats[m.seat];
  switch (m.mode) {
    case "retry":
      r.aiFault = { ...fault, retrying: true };
      runInference(r, s.profile, fault.attempts);
      break;
    case "switch": {
      const model = getRescueModels().find((option) =>
        option.provider === m.provider && option.model === m.model &&
        (option.provider !== fault.provider || option.model !== fault.model),
      );
      if (!model) throw Error("请选择已检测可用的其他模型");
      s.profile = { ...s.profile, ...model };
      r.aiFault = null;
      if (model.provider === ruleBot.provider) playRuleTurn(r);
      else runInference(r, s.profile);
      break;
    }
    case "ruleGame":
      s.profile = { ...s.profile, ...ruleBot };
      playRuleTurn(r);
      break;
    case "ruleTurn":
      playRuleTurn(r);
      break;
    default:
      throw Error("未知救援方式");
  }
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
  reclaimSeat(r, i);
  if (r.host === i) {
    clearHostTransfer(r);
    r.hostGraceExpired = false;
  } else if (r.hostGraceExpired && !r.seats[r.host]?.ws) {
    handOffHost(r);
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
            hostTransfer: null,
            hostNotice: "",
            hostGraceExpired: false,
            aiFault: null,
            inference: null,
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
        if (r.host === i) {
          handOffHost(r);
          if (r.hostGraceExpired) r.host = r.seats.findIndex((x) => x.token);
        }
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
        !r.inference &&
        !r.aiFault &&
        r.game.turn === i &&
        !s.away &&
        m.seq === r.game.seq
      ) {
        play(r.game, m.id);
      } else if (m.type === "away" && r.game && !r.game.done) {
        s.away = true;
      } else if (m.type === "back" && r.game && !r.game.done) {
        reclaimSeat(r, i);
      } else if (m.type === "rescue") {
        rescue(r, i, m);
        return;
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
    s.deadline = Date.now() + awayGraceMs;
    if (r.host === ws.seat) scheduleHostTransfer(r);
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
      clearHostTransfer(r);
      r.inference?.controller.abort();
      rooms.delete(id);
    }
}, 15000).unref();
await refreshModels();
setInterval(() => refreshModels("ollama").then(broadcastAll).catch(() => {}), 60000).unref();
setInterval(() => refreshModels("bailian").then(broadcastAll).catch(() => {}), 300000).unref();
server.listen(port, "0.0.0.0", () =>
  console.log("Gem Atelier listening on " + server.address().port),
);
