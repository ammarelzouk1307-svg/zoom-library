import { DurableObject } from "cloudflare:workers";

const WORLD_WIDTH = 1600;
const WORLD_HEIGHT = 900;
const MAX_PLAYERS_PER_ROOM = 32;
const MAX_NAME_LENGTH = 16;

function cleanRoom(value) {
  return String(value || "zoom-library").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "zoom-library";
}

function cleanId(value) {
  const id = String(value || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return id || crypto.randomUUID();
}

function cleanName(value) {
  return String(value || "لاعب").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, MAX_NAME_LENGTH) || "لاعب";
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "ZOOM LIBRARY multiplayer",
        transport: "websocket"
      });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      const room = cleanRoom(url.searchParams.get("room"));
      const id = env.GAME_ROOMS.idFromName(room);
      return env.GAME_ROOMS.get(id).fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sessions = new Map();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();
      if (attachment?.id) this.sessions.set(ws, attachment);
    }

    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong")
      );
    } catch (_) {}
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const url = new URL(request.url);
    const liveSockets = this.ctx.getWebSockets();

    if (liveSockets.length >= MAX_PLAYERS_PER_ROOM) {
      return json({ error: "الغرفة ممتلئة حاليًا. جرّب رمز غرفة آخر." }, 429);
    }

    const id = cleanId(url.searchParams.get("id"));
    const name = cleanName(url.searchParams.get("name"));

    const player = {
      id,
      name,
      x: clampNumber(url.searchParams.get("x"), 0, WORLD_WIDTH, 800),
      y: clampNumber(url.searchParams.get("y"), 0, WORLD_HEIGHT, 650),
      dir: clampNumber(url.searchParams.get("dir"), 0, 3, 0),
      walk: 0,
      moving: false,
      updatedAt: Date.now(),
    };

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(player);
    this.sessions.set(server, player);

    const players = [...this.sessions.values()].map(p => ({ ...p }));

    try {
      server.send(JSON.stringify({ type: "snapshot", players }));
    } catch (_) {}

    this.broadcast({ type: "player", player }, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const current = this.sessions.get(ws) || ws.deserializeAttachment();
    if (!current?.id) return;

    let data;

    try {
      const text = typeof message === "string"
        ? message
        : new TextDecoder().decode(message);

      if (text.length > 2048) return;
      data = JSON.parse(text);
    } catch (_) {
      return;
    }

    if (data?.type !== "state") return;

    const now = Date.now();
    if (now - (current.updatedAt || 0) < 22) return;

    const player = {
      ...current,
      x: clampNumber(data.x, 0, WORLD_WIDTH, current.x),
      y: clampNumber(data.y, 0, WORLD_HEIGHT, current.y),
      dir: clampNumber(data.dir, 0, 3, current.dir),
      walk: clampNumber(data.walk, 0, 100000, current.walk),
      moving: Boolean(data.moving),
      updatedAt: now,
    };

    ws.serializeAttachment(player);
    this.sessions.set(ws, player);
    this.broadcast({ type: "player", player }, ws);
  }

  webSocketClose(ws) {
    this.removeSocket(ws);
  }

  webSocketError(ws) {
    this.removeSocket(ws);
  }

  removeSocket(ws) {
    const player = this.sessions.get(ws) || ws.deserializeAttachment();
    this.sessions.delete(ws);

    if (player?.id) {
      this.broadcast({ type: "leave", id: player.id });
    }

    try {
      ws.close();
    } catch (_) {}
  }

  broadcast(payload, except = null) {
    const message = JSON.stringify(payload);

    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;

      try {
        ws.send(message);
      } catch (_) {
        this.sessions.delete(ws);
      }
    }
  }
}
