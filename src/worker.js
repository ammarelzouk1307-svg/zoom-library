import { DurableObject } from "cloudflare:workers";

const WORLD_WIDTH = 1600;
const WORLD_HEIGHT = 900;
const MAX_PLAYERS_PER_ROOM = 32;
const MAX_NAME_LENGTH = 16;
const MAX_BOARD_BYTES = 850_000;
const DIRECTORY_ID = "zoom-library-directory-v1";
const HOME_LOBBY_CODE = "zoom-library-home";

function cleanRoom(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24);
}

function firstParam(url, names) {
  for (const name of names) {
    const value = url.searchParams.get(name);
    if (value !== null && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}

function roomFromURL(url) {
  return cleanRoom(firstParam(url, ["room", "roomCode", "roomId", "code", "class", "classroom", "classCode"]));
}

function ownerTokenFromURL(url) {
  return firstParam(url, ["owner", "ownerToken", "teacherToken", "token"]);
}

function roleFromURL(url) {
  const roleValues = ["role", "userRole", "participantRole", "type", "mode"]
    .map((key) => String(url.searchParams.get(key) || "").trim().toLowerCase());

  const teacherFlags = ["teacher", "isTeacher"]
    .map((key) => String(url.searchParams.get(key) || "").trim().toLowerCase());

  const roleSaysTeacher = roleValues.some((value) =>
    ["teacher", "tutor", "host", "مدرس", "المعلم"].includes(value)
  );

  const flagSaysTeacher = teacherFlags.some((value) =>
    ["1", "true", "yes", "teacher"].includes(value)
  );

  const hasOwnerToken = !!firstParam(url, ["owner", "ownerToken", "teacherToken"]);

  return roleSaysTeacher || flagSaysTeacher || hasOwnerToken ? "teacher" : "student";
}

function normalizedPath(pathname) {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

function cleanId(value) {
  const id = String(value || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return id || crypto.randomUUID();
}

function cleanName(value) {
  return String(value || "لاعب")
    .replace(/[<>\u0000-\u001f]/g, "")
    .trim()
    .slice(0, MAX_NAME_LENGTH) || "لاعب";
}

function cleanText(value, max = 50) {
  return String(value || "")
    .replace(/[<>\u0000-\u001f]/g, "")
    .trim()
    .slice(0, max);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function hashRoomPassword(room, password) {
  const value = String(password || "");
  const bytes = new TextEncoder().encode(String(room) + "|" + value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n)
    ? Math.max(min, Math.min(max, n))
    : fallback;
}

function normalizeRoomMediaPolicy(value) {
  const result = {};
  for (const kind of ["audio", "video"]) {
    const entry = value?.[kind] || {};
    const mode = ["all", "closed", "selected"].includes(entry.mode) ? entry.mode : "all";
    const allowedIds = Array.isArray(entry.allowedIds)
      ? [...new Set(entry.allowedIds.map((id) => String(id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80)).filter(Boolean))]
      : [];
    result[kind] = { mode, allowedIds };
  }
  return result;
}
function isRoomMediaLocked(id, kind, mediaLocks, roomPolicy) {
  const policy = roomPolicy?.[kind] || { mode: "all", allowedIds: [] };
  if (policy.mode === "closed") return true;
  if (policy.mode === "selected") return !policy.allowedIds.includes(id);
  return !!mediaLocks?.[id]?.[kind];
}

async function directoryRequest(env, path, body, method = "POST") {
  const id = env.GAME_ROOMS.idFromName(DIRECTORY_ID);
  const init = {
    method,
    headers: { "content-type": "application/json" },
  };

  if (body !== undefined) init.body = JSON.stringify(body);

  return env.GAME_ROOMS.get(id).fetch(
    new Request(`https://directory.internal/directory${path}`, init)
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = normalizedPath(url.pathname);

    if (path === "/health") {
      try {
        const directoryResponse = await directoryRequest(env, "/list", undefined, "GET");
        const directory = await directoryResponse.json();
        if (!directoryResponse.ok || !directory.ok) {
          return json({
            ok: false,
            service: "ZOOM LIBRARY classroom",
            build: "room-entry-repair-2026-12-20",
            error: directory.error || "تعذر الوصول إلى قاعدة بيانات الفصول.",
          }, 503);
        }
        return json({
          ok: true,
          service: "ZOOM LIBRARY classroom",
          build: "room-entry-repair-2026-12-20",
          transport: "websocket",
          durableObjects: true,
          directory: true,
          roomCount: Array.isArray(directory.rooms) ? directory.rooms.length : 0,
          media: "webrtc-signalling",
        });
      } catch (error) {
        return json({
          ok: false,
          service: "ZOOM LIBRARY classroom",
          build: "room-entry-repair-2026-12-20",
          error: "تعذر تشغيل قاعدة بيانات الفصول: " + String(error?.message || error),
        }, 503);
      }
    }

    if (
      (path === "/api/rooms" || path === "/api/rooms/list") &&
      request.method === "GET"
    ) {
      const response = await directoryRequest(env, "/list", undefined, "GET");
      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    }

    if (
      (path === "/api/rooms" || path === "/api/rooms/create") &&
      request.method === "POST"
    ) {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "بيانات الغرفة غير صالحة." }, 400);
      }

      const response = await directoryRequest(env, "/create", body);

      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    }

    if (path === "/api/rooms/settings" && request.method === "GET") {
      const room = cleanRoom(url.searchParams.get("room") || url.searchParams.get("code"));
      const ownerToken = url.searchParams.get("ownerToken") || "";
      if (!room) return json({ error: "كود الفصل غير صالح." }, 400);
      const query = "/settings?room=" + encodeURIComponent(room) +
        "&ownerToken=" + encodeURIComponent(ownerToken);
      const response = await directoryRequest(env, query, undefined, "GET");
      return new Response(response.body, { status: response.status, headers: response.headers });
    }

    if (path === "/api/rooms/settings" && request.method === "POST") {
      let body;
      try { body = await request.json(); }
      catch { return json({ error: "إعدادات الفصل غير صالحة." }, 400); }
      const response = await directoryRequest(env, "/settings", body);
      return new Response(response.body, { status: response.status, headers: response.headers });
    }

    if (path === "/api/rooms/leave" && request.method === "POST") {
      let body;
      try { body = await request.json(); }
      catch { return json({ ok: false, error: "بيانات مغادرة الفصل غير صالحة." }, 400); }

      const room = cleanRoom(body.room || body.code);
      const participantId = String(body.id || "")
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 80);
      const sessionToken = String(body.sessionToken || "").slice(0, 160);

      if (!room || !participantId || !sessionToken) {
        return json({ ok: false, error: "بيانات مغادرة الفصل غير مكتملة." }, 400);
      }

      const response = await directoryRequest(env, "/presence", {
        room,
        event: "leave",
        id: participantId,
        sessionToken,
      });
      let result;
      try { result = await response.json(); }
      catch { return json({ ok: false, error: "تعذر تحديث حالة الحضور." }, 503); }
      return json(result, response.status);
    }

    if (path === "/api/rooms/delete" && request.method === "POST") {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "بيانات الحذف غير صالحة." }, 400);
      }

      const response = await directoryRequest(env, "/delete", body);

      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    }

    if (
      (path === "/api/rooms/join" || path === "/api/rooms/authorize") &&
      request.method === "POST"
    ) {
      let body;

      try {
        body = await request.json();
      } catch {
        return json({ error: "بيانات دخول الفصل غير صالحة." }, 400);
      }

      const room = cleanRoom(
        body.room || body.roomCode || body.code || body.classCode
      );

      const role =
        String(body.role || body.userRole || body.type || "").toLowerCase() === "teacher"
          ? "teacher"
          : "student";

      if (!room) {
        return json({ error: "اكتب كود الفصل أولًا." }, 400);
      }

      const response = await directoryRequest(env, "/authorize", {
        room,
        role,
        ownerToken:
          body.ownerToken ||
          body.owner ||
          body.teacherToken ||
          body.token ||
          "",
        password: String(body.password || ""),
      });

      const result = await response.json();

      // دخول الطالب يعتمد على وجود الفصل فقط، وليس وجود المدرّس أونلاين.
      return json(result, response.status);
    }

    if (path === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      if (request.method !== "GET") {
        return json({ error: "طلب دخول الفصل لازم يكون GET." }, 405);
      }

      const room = roomFromURL(url);
      const role = roleFromURL(url);

      if (!room) {
        return json({ error: "كود الفصل غير موجود في رابط الدخول." }, 400);
      }

      // The homepage lobby is a dedicated system room. It is intentionally
      // unavailable to teacher mode and does not appear in the class directory.
      if (room === HOME_LOBBY_CODE) {
        if (role !== "student") return json({ error: "غرفة الرئيسية مخصصة للحضور فقط." }, 403);
      } else {
        let auth;

        try {
          const authResponse = await directoryRequest(env, "/authorize", {
            room,
            role,
            ownerToken: ownerTokenFromURL(url),
            password: firstParam(url, ["password"]),
          });

          auth = await authResponse.json();

          if (!authResponse.ok || !auth.ok) {
            return json({
              error: auth.error ||
                "الغرفة غير موجودة أو لا تملك صلاحية المدرّس.",
            }, 403);
          }
        } catch {
          return json({
            error: "تعذر التحقق من الغرفة. حاول مرة أخرى.",
          }, 503);
        }
      }

      // نمرر طلب WebSocket الأصلي كما هو إلى Durable Object.
      const id = env.GAME_ROOMS.idFromName(room);
      return env.GAME_ROOMS.get(id).fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.env = env;
    this.sessions = new Map();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();

      if (attachment?.id) {
        const restored = attachment.sessionToken
          ? attachment
          : { ...attachment, sessionToken: crypto.randomUUID() + crypto.randomUUID() };
        try { ws.serializeAttachment(restored); } catch (_) {}
        this.sessions.set(ws, restored);
      }
    }

    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong")
      );
    } catch (_) {}
  }

  async _directoryFetch(request) {
    const url = new URL(request.url);

    if (
      url.pathname === "/directory/list" &&
      request.method === "GET"
    ) {
      const records = await this.ctx.storage.list({
        prefix: "room:",
      });

      const rooms = [...records.values()]
        .filter((room) => !room.system)
        .map((room) => ({
          code: room.code,
          title: room.title,
          teacherName: room.teacherName,
          teacherAvatar: room.teacherAvatar,
          createdAt: room.createdAt,
          teacherOnline: !!room.teacherOnline,
          activeCount: Object.keys(room.activePlayers || {}).length,
          boardOpen: !!room.boardOpen,
          startMode: room.startMode === "board" ? "board" : "world",
          passwordRequired: !!room.passwordHash,
        }))
        .sort((a, b) => b.createdAt - a.createdAt);

      return json({ ok: true, rooms });
    }

    if (
      url.pathname === "/directory/create" &&
      request.method === "POST"
    ) {
      let data;

      try {
        data = await request.json();
      } catch {
        return json({ error: "بيانات غير صالحة." }, 400);
      }

      const code = cleanRoom(data.code);
      const title = cleanText(data.title, 48);
      const teacherName = cleanName(data.teacherName);
      const ownerToken = String(data.ownerToken || "");
      const password = String(data.password || "").trim();
      const startMode = data.startMode === "board" ? "board" : "world";

      if (
        !/^[a-z0-9_-]{4,24}$/.test(code) ||
        !title ||
        ownerToken.length < 30
      ) {
        return json({
          error: "أكمل اسم الفصل، ورمز الغرفة، وبيانات المدرّس.",
        }, 400);
      }
      if (password && (password.length < 4 || password.length > 48)) {
        return json({ error: "كلمة مرور الفصل يجب أن تكون بين 4 و48 حرفًا." }, 400);
      }

      const key = `room:${code}`;
      const existing = await this.ctx.storage.get(key);

      if (existing) {
        return json({
          error: "رمز الغرفة مستخدم بالفعل. أنشئ فصلًا جديدًا.",
        }, 409);
      }

      const room = {
        code,
        title,
        teacherName,
        teacherAvatar: cleanText(data.teacherAvatar, 8) || "🧑‍🏫",
        ownerToken,
        createdAt: Date.now(),
        teacherOnline: false,
        activePlayers: {},
        boardOpen: false,
        startMode,
        ...(password ? { passwordHash: await hashRoomPassword(code, password) } : {}),
      };

      await this.ctx.storage.put(key, room);

      return json({
        ok: true,
        room: {
          code,
          title,
          teacherName,
          teacherAvatar: room.teacherAvatar,
          createdAt: room.createdAt,
          teacherOnline: false,
          activeCount: 0,
          startMode: room.startMode,
          passwordRequired: !!room.passwordHash,
        },
      }, 201);
    }

    if (url.pathname === "/directory/settings" && request.method === "GET") {
      const code = cleanRoom(url.searchParams.get("room"));
      const ownerToken = url.searchParams.get("ownerToken") || "";
      const room = await this.ctx.storage.get("room:" + code);
      if (!room) return json({ error: "الفصل غير موجود." }, 404);
      if (!ownerToken || ownerToken !== room.ownerToken) {
        return json({ error: "لا تملك صلاحية إدارة هذا الفصل." }, 403);
      }
      return json({ ok: true, passwordRequired: !!room.passwordHash });
    }

    if (url.pathname === "/directory/settings" && request.method === "POST") {
      let data;
      try { data = await request.json(); }
      catch { return json({ error: "إعدادات الفصل غير صالحة." }, 400); }
      const code = cleanRoom(data.room || data.code);
      const room = await this.ctx.storage.get("room:" + code);
      if (!room) return json({ error: "الفصل غير موجود." }, 404);
      if (!data.ownerToken || String(data.ownerToken) !== room.ownerToken) {
        return json({ error: "لا تملك صلاحية إدارة هذا الفصل." }, 403);
      }
      const password = String(data.password || "").trim();
      if (password && (password.length < 4 || password.length > 48)) {
        return json({ error: "كلمة المرور يجب أن تكون بين 4 و48 حرفًا." }, 400);
      }
      if (password) room.passwordHash = await hashRoomPassword(code, password);
      else delete room.passwordHash;
      room.updatedAt = Date.now();
      await this.ctx.storage.put("room:" + code, room);
      return json({ ok: true, passwordRequired: !!room.passwordHash });
    }

    if (
      url.pathname === "/directory/delete" &&
      request.method === "POST"
    ) {
      let data;

      try {
        data = await request.json();
      } catch {
        return json({ error: "بيانات الحذف غير صالحة." }, 400);
      }

      const code = cleanRoom(data.code);

      if (!code) {
        return json({ error: "كود الفصل غير صالح." }, 400);
      }

      const key = `room:${code}`;
      const room = await this.ctx.storage.get(key);

      if (!room) {
        return json({
          error: "الفصل غير موجود أو تم حذفه بالفعل.",
        }, 404);
      }

      if (!data.ownerToken || String(data.ownerToken) !== room.ownerToken) {
        return json({
          error: "لا تملك صلاحية حذف هذا الفصل.",
        }, 403);
      }

      await this.ctx.storage.delete(key);

      try {
        const roomId = this.env.GAME_ROOMS.idFromName(code);

        await this.env.GAME_ROOMS.get(roomId).fetch(
          new Request("https://room.internal/close-room", {
            method: "POST",
          })
        );
      } catch (_) {}

      return json({ ok: true, deleted: code });
    }

    if (
      url.pathname === "/directory/authorize" &&
      request.method === "POST"
    ) {
      let data;

      try {
        data = await request.json();
      } catch {
        return json({ error: "بيانات غير صالحة." }, 400);
      }

      const code = cleanRoom(data.room);
      const role =
        data.role === "teacher" ? "teacher" : "student";

      const room = await this.ctx.storage.get(`room:${code}`);

      if (!room) {
        return json({
          error: "الفصل غير موجود. اطلب من المدرّس إنشاءه أولًا.",
        }, 404);
      }

      if (role === "student" && room.passwordHash) {
        const password = String(data.password || "");
        if (!password) {
          return json({
            ok: false,
            code: "PASSWORD_REQUIRED",
            error: "هذا الفصل محمي بكلمة مرور. اكتب كلمة مرور الفصل.",
          }, 403);
        }
        const suppliedHash = await hashRoomPassword(code, password);
        if (suppliedHash !== room.passwordHash) {
          return json({
            ok: false,
            code: "PASSWORD_INVALID",
            error: "كلمة المرور غير صحيحة. تأكد من المدرّس وجرب مرة أخرى.",
          }, 403);
        }
      }

      if (
        role === "teacher" &&
        (!data.ownerToken || data.ownerToken !== room.ownerToken)
      ) {
        return json({
          error: "رمز المدرّس غير صحيح على هذا الجهاز.",
        }, 403);
      }

      // لا يوجد أي شرط يشترط أن يكون المدرّس متصلًا لدخول الطالب.
      return json({
        ok: true,
        room: {
          code: room.code,
          title: room.title,
          teacherName: room.teacherName,
        },
        role,
      });
    }

    if (
      url.pathname === "/directory/presence" &&
      request.method === "POST"
    ) {
      let data;

      try {
        data = await request.json();
      } catch {
        return json({ error: "بيانات غير صالحة." }, 400);
      }

      const code = cleanRoom(data.room);
      const key = `room:${code}`;
      let room = await this.ctx.storage.get(key);

      if (!room && code === HOME_LOBBY_CODE && data.event === "join") {
        room = {
          code: HOME_LOBBY_CODE,
          title: "الرئيسية",
          teacherName: "ZOOM LIBRARY",
          teacherAvatar: "🏠",
          createdAt: Date.now(),
          teacherOnline: false,
          activePlayers: {},
          boardOpen: false,
          system: true,
        };
        await this.ctx.storage.put(key, room);
      }

      if (!room) return json({ ok: false }, 404);

      room.activePlayers ||= {};

      const id = cleanId(data.id);

      if (data.event === "leave") {
        const existing = room.activePlayers[id];
        if (!existing) {
          return json({ ok: true, removed: false, teacherOnline: !!room.teacherOnline });
        }

        const suppliedToken = String(data.sessionToken || "");
        // Entries created before leave tokens were introduced remain removable
        // during this migration; new entries require an exact per-session match.
        if (!suppliedToken || (existing.sessionToken && existing.sessionToken !== suppliedToken)) {
          return json({ ok: false, error: "جلسة المغادرة غير مطابقة." }, 403);
        }
        delete room.activePlayers[id];

        const anotherTeacher = Object.values(room.activePlayers)
          .some((p) => p.role === "teacher");
        if (existing.role === "teacher" && !anotherTeacher) room.boardOpen = false;
      } else if (
        data.event === "join" ||
        data.event === "update"
      ) {
        const previous = room.activePlayers[id] || {};
        room.activePlayers[id] = {
          id,
          sessionToken: String(data.sessionToken || previous.sessionToken || ""),
          name: cleanName(data.name),
          role: data.role === "teacher" ? "teacher" : "student",
          avatar: cleanText(data.avatar, 8) || "🙂",
          audio: !!data.audio,
          video: !!data.video,
        };
      }

      room.teacherOnline = Object.values(room.activePlayers)
        .some((p) => p.role === "teacher");

      if (data.boardOpen !== undefined) {
        room.boardOpen = !!data.boardOpen;
      }

      room.updatedAt = Date.now();

      await this.ctx.storage.put(key, room);

      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  }

  async _directoryPresence(event, player, boardOpen) {
    if (!player?.id) return;

    try {
      await directoryRequest(this.env, "/presence", {
        room: player.room,
        event,
        id: player.id,
        sessionToken: player.sessionToken || "",
        name: player.name,
        role: player.role,
        avatar: player.avatar,
        audio: player.audio,
        video: player.video,
        ...(boardOpen === undefined ? {} : { boardOpen }),
      });
    } catch (_) {}
  }

  async fetch(request) {
    const internalUrl = new URL(request.url);

    if (internalUrl.pathname.startsWith("/directory/")) {
      return this._directoryFetch(request);
    }

    if (
      normalizedPath(internalUrl.pathname) === "/close-room" &&
      request.method === "POST"
    ) {
      this.broadcast({
        type: "room-deleted",
        message: "قام المدرّس بحذف هذا الفصل.",
      });

      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4001, "room deleted");
        } catch (_) {}
      }

      this.sessions.clear();

      return json({ ok: true });
    }

    if (
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
    ) {
      return new Response("WebSocket upgrade required", {
        status: 426,
      });
    }

    const url = new URL(request.url);
    const role = roleFromURL(url);

    const liveSockets = [...this.ctx.getWebSockets()];
    const replacedTeacherSockets = [];

    // The outer Worker has already verified the room owner's token.
    // Replace a previous teacher socket instead of leaving the owner locked out
    // after a tab refresh, reconnect, or an old browser session.
    if (role === "teacher") {
      for (const socket of liveSockets) {
        const person = this.sessions.get(socket) || socket.deserializeAttachment();
        if (person?.role !== "teacher") continue;
        try { socket.send(JSON.stringify({ type: "teacher-session-replaced", message: "تم فتح الفصل من جلسة مدرس أخرى." })); } catch (_) {}
        replacedTeacherSockets.push(socket);
        await this.removeSocket(socket);
      }
    }

    const activeSocketCount = liveSockets.length - replacedTeacherSockets.length;
    if (activeSocketCount >= MAX_PLAYERS_PER_ROOM) {
      return json({
        error: "الفصل ممتلئ حاليًا (32 شخصًا).",
      }, 429);
    }

    const requestedPlayerId = cleanId(url.searchParams.get("id"));
    const roomMediaLocks = await this.ctx.storage.get("mediaLocks") || {};
    const roomMediaPolicy = normalizeRoomMediaPolicy(await this.ctx.storage.get("roomMediaPolicy"));
    const audioLocked = role === "student" && isRoomMediaLocked(requestedPlayerId, "audio", roomMediaLocks, roomMediaPolicy);
    const videoLocked = role === "student" && isRoomMediaLocked(requestedPlayerId, "video", roomMediaLocks, roomMediaPolicy);
    const player = {
      id: requestedPlayerId,
      sessionToken: crypto.randomUUID() + crypto.randomUUID(),
      name: cleanName(url.searchParams.get("name")),
      role,
      avatar: cleanText(url.searchParams.get("avatar"), 8) || "🙂",
      room: roomFromURL(url),
      x: clampNumber(url.searchParams.get("x"), 0, WORLD_WIDTH, 800),
      y: clampNumber(url.searchParams.get("y"), 0, WORLD_HEIGHT, 650),
      dir: clampNumber(url.searchParams.get("dir"), 0, 3, 0),
      walk: 0,
      moving: false,
      audio: false,
      video: false,
      audioLocked,
      videoLocked,
      handRaised: false,
      updatedAt: Date.now(),
    };

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(player);
    this.sessions.set(server, player);

    const boardState = await this.ctx.storage.get("boardState") || {
      open: false,
      data: null,
    };
    const boardPermissions = await this.ctx.storage.get("boardPermissions") || {
      allowStudentEdit: false,
      allowedEditorIds: [],
      allowStudentShare: false,
      allowedSharerIds: [],
    };
    const screenShare = await this.ctx.storage.get("screenShareState") || { active: false };
    const classroomScene = await this.ctx.storage.get("classroomScene") || { mode: "explain", updatedAt: 0 };
    const boardPresentation = await this.ctx.storage.get("boardPresentation") || { active: false, indices: [], index: 0, updatedAt: 0 };
    const chatEnabled = (await this.ctx.storage.get("chatEnabled")) !== false;

    const players = [...this.sessions.values()]
      .map(({ sessionToken, ...p }) => ({ ...p }));

    try {
      server.send(JSON.stringify({
        type: "snapshot",
        room: player.room,
        leaveToken: player.sessionToken,
        players,
        board: boardState,
        boardPermissions,
        screenShare,
        classroomScene,
        boardPresentation,
        chatEnabled,
        mediaPolicy: roomMediaPolicy,
      }));
    } catch (_) {}

    if (role === "student" && (player.audioLocked || player.videoLocked)) {
      try { server.send(JSON.stringify({ type: "teacher-media-policy", audioLocked: player.audioLocked, videoLocked: player.videoLocked, message: "توجد قيود وسائط مفعّلة من المدرّس في هذا الفصل." })); } catch (_) {}
    }

    this.broadcast({ type: "player", player }, server);

    await this._directoryPresence("join", player, boardState.open);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(ws, message) {
    const current =
      this.sessions.get(ws) || ws.deserializeAttachment();

    if (!current?.id || current.left) return;

    let data;

    try {
      const raw =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message);

      if (raw.length > 1_000_000) return;

      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (data?.type === "leave") {
      await this.removeSocket(ws, {
        forceIdentity: true,
        requestId: cleanText(data.requestId, 80),
      });
      return;
    }

    if (data?.type === "teacher-control") {
      if (current.role !== "teacher") return;
      const action = String(data.action || "");
      if (action === "end-meeting") {
        this.broadcast({
          type: "room-ended",
          message: "أنهى المدرّس الاجتماع. يمكنك العودة إلى قائمة الفصول.",
        });
        for (const socket of this.ctx.getWebSockets()) {
          try { socket.close(4005, "meeting ended by teacher"); } catch (_) {}
        }
        return;
      }
      if (action === "chat-toggle") {
        const enabled = !!data.enabled;
        await this.ctx.storage.put("chatEnabled", enabled);
        this.broadcast({ type: "chat-settings", enabled });
        return;
      }
      if (action === "clear-chat") {
        this.broadcast({ type: "chat-clear" });
        return;
      }
      if (action === "board-permissions") {
        // Only currently connected students can be added to the editor allowlist.
        const connectedStudentIds = new Set(
          [...this.ctx.getWebSockets()]
            .map((socket) => this.sessions.get(socket) || socket.deserializeAttachment())
            .filter((person) => person?.role === "student" && person.id)
            .map((person) => String(person.id))
        );
        const requestedEditorIds = Array.isArray(data.allowedEditorIds)
          ? [...new Set(data.allowedEditorIds.map((id) => String(id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80)).filter(Boolean))]
          : [];
        const allowedEditorIds = data.allowStudentEdit ? requestedEditorIds.filter((id) => connectedStudentIds.has(id)) : [];
        const requestedSharerIds = Array.isArray(data.allowedSharerIds)
          ? [...new Set(data.allowedSharerIds.map((id) => String(id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80)).filter(Boolean))] : [];
        const allowedSharerIds = data.allowStudentShare ? requestedSharerIds.filter((id) => connectedStudentIds.has(id)) : [];
        const permissions = {allowStudentEdit:allowedEditorIds.length>0,allowedEditorIds,allowStudentShare:allowedSharerIds.length>0,allowedSharerIds};
        await this.ctx.storage.put("boardPermissions", permissions);
        this.broadcast({ type: "board-permissions", permissions });
        const activeShare = await this.ctx.storage.get("screenShareState");
        if (activeShare?.active && activeShare.ownerId !== current.id && !allowedSharerIds.includes(String(activeShare.ownerId))) {
          const stopped = { active: false, ownerId: activeShare.ownerId, name: activeShare.name || "", updatedAt: Date.now() };
          await this.ctx.storage.put("screenShareState", stopped);
          this.broadcast({ type: "screen-share-state", ...stopped, message: "أوقف المدرّس مشاركة الشاشة بعد تغيير الصلاحيات." });
        }
        try {
          ws.send(JSON.stringify({type:"teacher-control-result",ok:true,message:"تم حفظ الصلاحيات: الرسم لـ "+allowedEditorIds.length+" طالب، ومشاركة الشاشة لـ "+allowedSharerIds.length+" طالب."}));
        } catch (_) {}
        return;
      }
      if (action === "scene-mode") {
        const allowedModes = new Set(["explain", "board", "screen", "discussion", "break"]);
        const mode = String(data.mode || "");
        if (!allowedModes.has(mode)) {
          try { ws.send(JSON.stringify({ type: "teacher-control-result", ok: false, message: "مشهد الفصل غير صالح." })); } catch (_) {}
          return;
        }
        const now = Date.now();
        const requestedMinutes = Number(data.durationMinutes);
        const durationMinutes = mode === "break"
          ? Math.max(1, Math.min(180, Number.isFinite(requestedMinutes) && requestedMinutes > 0 ? Math.floor(requestedMinutes) : 5))
          : 0;
        const classroomScene = {
          mode,
          updatedAt: now,
          updatedBy: current.id,
          ...(mode === "break" ? { durationMinutes, endsAt: now + durationMinutes * 60_000 } : {}),
        };
        await this.ctx.storage.put("classroomScene", classroomScene);
        if (mode === "break") {
          await this.ctx.storage.setAlarm(classroomScene.endsAt);
        } else {
          try { await this.ctx.storage.deleteAlarm(); } catch (_) {}
        }
        this.broadcast({ type: "classroom-scene", ...classroomScene });
        try {
          ws.send(JSON.stringify({
            type: "teacher-control-result",
            ok: true,
            message: mode === "break"
              ? "بدأت الاستراحة لمدة " + durationMinutes + " دقيقة."
              : "تم تطبيق المشهد على كل الموجودين.",
          }));
        } catch (_) {}
        return;
      }
      if (action === "media-policy") {
        const kind = data.kind === "video" ? "video" : data.kind === "audio" ? "audio" : null;
        const mode = ["all", "closed", "selected"].includes(data.mode) ? data.mode : null;
        if (!kind || !mode) {
          try { ws.send(JSON.stringify({ type: "teacher-control-result", ok: false, message: "إعدادات المايك أو الكاميرا غير صحيحة." })); } catch (_) {}
          return;
        }
        const students = [...this.ctx.getWebSockets()].map((socket) => ({
          socket, person: this.sessions.get(socket) || socket.deserializeAttachment(),
        })).filter(({ person }) => person?.role === "student" && person.id);
        const connectedIds = new Set(students.map(({ person }) => person.id));
        const requestedIds = Array.isArray(data.allowedIds)
          ? [...new Set(data.allowedIds.map((id) => String(id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80)).filter(Boolean))]
          : [];
        const allowedIds = mode === "selected" ? requestedIds.filter((id) => connectedIds.has(id)) : [];
        const roomPolicy = normalizeRoomMediaPolicy(await this.ctx.storage.get("roomMediaPolicy"));
        roomPolicy[kind] = { mode, allowedIds };
        const locks = await this.ctx.storage.get("mediaLocks") || {};
        if (mode === "all") {
          for (const id of Object.keys(locks)) if (locks[id]) locks[id][kind] = false;
          await this.ctx.storage.put("mediaLocks", locks);
        }
        await this.ctx.storage.put("roomMediaPolicy", roomPolicy);
        for (const { socket, person } of students) {
          const locked = isRoomMediaLocked(person.id, kind, locks, roomPolicy);
          const updated = {
            ...person,
            audioLocked: kind === "audio" ? locked : !!person.audioLocked,
            videoLocked: kind === "video" ? locked : !!person.videoLocked,
            updatedAt: Date.now(),
          };
          if (kind === "audio" && locked) updated.audio = false;
          if (kind === "video" && locked) updated.video = false;
          socket.serializeAttachment(updated);
          this.sessions.set(socket, updated);
          try {
            socket.send(JSON.stringify({
              type: "teacher-media-policy",
              audioLocked: updated.audioLocked,
              videoLocked: updated.videoLocked,
              message: locked
                ? (kind === "audio" ? "المدرّس أغلق المايك في هذا الفصل." : "المدرّس أغلق الكاميرا في هذا الفصل.")
                : (kind === "audio" ? "المدرّس سمح لك بتشغيل المايك بنفسك." : "المدرّس سمح لك بتشغيل الكاميرا بنفسك."),
            }));
          } catch (_) {}
          this.broadcast({ type: "player", player: updated });
          await this._directoryPresence("update", updated);
        }
        try {
          ws.send(JSON.stringify({ type: "media-policy-state", policy: roomPolicy }));
          ws.send(JSON.stringify({
            type: "teacher-control-result", ok: true,
            message: mode === "closed"
              ? (kind === "audio" ? "تم قفل المايك عن كل الطلاب." : "تم قفل الكاميرا عن كل الطلاب.")
              : mode === "all"
                ? (kind === "audio" ? "تم السماح لكل الطلاب بتشغيل المايك." : "تم السماح لكل الطلاب بتشغيل الكاميرا.")
                : (kind === "audio" ? "تم السماح للطلاب المحددين بتشغيل المايك فقط." : "تم السماح للطلاب المحددين بتشغيل الكاميرا فقط."),
          }));
        } catch (_) {}
        return;
      }
      if (action === "media-lock") {
        const targetId = String(data.targetId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
        const kind = data.kind === "video" ? "video" : "audio";
        const locked = !!data.locked;
        const target = [...this.ctx.getWebSockets()].find((socket) => {
          const person = this.sessions.get(socket) || socket.deserializeAttachment();
          return person?.id === targetId && person?.role === "student";
        });
        if (!target) {
          try { ws.send(JSON.stringify({ type: "teacher-control-result", ok: false, message: "الطالب غير متصل الآن." })); } catch (_) {}
          return;
        }
        const locks = await this.ctx.storage.get("mediaLocks") || {};
        locks[targetId] = { ...(locks[targetId] || {}), [kind]: locked };
        await this.ctx.storage.put("mediaLocks", locks);
        const person = this.sessions.get(target) || target.deserializeAttachment();
        const roomPolicy = normalizeRoomMediaPolicy(await this.ctx.storage.get("roomMediaPolicy"));
        const updated = {
          ...person,
          audioLocked: isRoomMediaLocked(targetId, "audio", locks, roomPolicy),
          videoLocked: isRoomMediaLocked(targetId, "video", locks, roomPolicy),
        };
        if (kind === "audio" && updated.audioLocked) updated.audio = false;
        if (kind === "video" && updated.videoLocked) updated.video = false;
        target.serializeAttachment(updated);
        this.sessions.set(target, updated);
        try { target.send(JSON.stringify({ type: "teacher-media-policy", audioLocked: updated.audioLocked, videoLocked: updated.videoLocked, message: locked ? (kind === "audio" ? "منع المدرّس تشغيل المايك." : "منع المدرّس تشغيل الكاميرا.") : (kind === "audio" ? "سمح المدرّس بتشغيل المايك." : "سمح المدرّس بتشغيل الكاميرا.") })); } catch (_) {}
        this.broadcast({ type: "player", player: updated });
        await this._directoryPresence("update", updated);
        try { ws.send(JSON.stringify({ type: "teacher-control-result", ok: true, message: locked ? "تم منع الوسيلة." : "تم السماح بالوسيلة." })); } catch (_) {}
        return;
      }
      if (action === "media-off") {
        const targetId = String(data.targetId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
        const kind = data.kind === "video" ? "video" : "audio";
        const target = [...this.ctx.getWebSockets()].find((socket) => {
          const person = this.sessions.get(socket) || socket.deserializeAttachment();
          return person?.id === targetId && person?.role === "student";
        });
        if (target) {
          try { target.send(JSON.stringify({ type: "teacher-media-control", kind, enabled: false, message: kind === "audio" ? "المدرّس كتم المايك عندك." : "المدرّس أغلق الكاميرا عندك." })); } catch (_) {}
        }
        return;
      }
      if (action === "kick-student") {
        const targetId = String(data.targetId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
        const targets = [...this.ctx.getWebSockets()].filter((socket) => {
          const person = this.sessions.get(socket) || socket.deserializeAttachment();
          return person?.id === targetId && person?.role === "student";
        });
        for (const target of targets) {
          try { target.send(JSON.stringify({ type: "teacher-kicked", message: "قام المدرّس بإخراجك من الفصل." })); } catch (_) {}
          try { target.close(4003, "removed by teacher"); } catch (_) {}
        }
        try { ws.send(JSON.stringify({ type: "teacher-control-result", ok: targets.length > 0, message: targets.length ? "تم إخراج الطالب من الغرفة." : "الطالب غير متصل الآن." })); } catch (_) {}
        return;
      }
      return;
    }

    if (data?.type === "hand-raise") {
      if (current.role !== "student") return;
      const raised = !!data.raised;
      const player = { ...current, handRaised: raised, updatedAt: Date.now() };
      ws.serializeAttachment(player);
      this.sessions.set(ws, player);
      this.broadcast({ type: "player", player }, ws);
      await this._directoryPresence("update", player);
      try { ws.send(JSON.stringify({ type: "hand-raise-result", raised })); } catch (_) {}
      return;
    }

    if (data?.type === "chat") {
      const messageText = cleanText(data.message, 280);
      if (!messageText) return;

      const chatEnabled = (await this.ctx.storage.get("chatEnabled")) !== false;
      if (current.role === "student" && !chatEnabled) {
        try { ws.send(JSON.stringify({ type: "chat-blocked", message: "الشات مغلق من المدرّس." })); } catch (_) {}
        return;
      }

      const scope = data.scope === "private" ? "private" : "group";
      const sentAt = Date.now();

      if (scope === "private") {
        // Private chat is strictly one-to-one: students can contact only the room teacher,
        // and the teacher can target one connected student at a time.
        const participants = [...this.ctx.getWebSockets()].map((socket) => ({
          socket,
          person: this.sessions.get(socket) || socket.deserializeAttachment(),
        })).filter(({ person }) => person?.id && !person.left);

        let recipient = null;
        if (current.role === "teacher") {
          const targetId = cleanText(data.targetId, 80);
          recipient = participants.find(({ person }) =>
            person.role === "student" && String(person.id) === targetId
          ) || null;
        } else if (current.role === "student") {
          const teacher = participants.find(({ person }) => person.role === "teacher");
          const requestedTeacherId = cleanText(data.targetId, 80);
          if (teacher && (!requestedTeacherId || requestedTeacherId === String(teacher.person.id))) {
            recipient = teacher;
          }
        }

        if (!recipient) {
          try {
            ws.send(JSON.stringify({
              type: "chat-private-result",
              ok: false,
              message: current.role === "teacher"
                ? "الطالب غير متصل حاليًا. اختر طالبًا موجودًا في الفصل."
                : "المدرّس غير متصل حاليًا. لم يتم إرسال الرسالة.",
            }));
          } catch (_) {}
          return;
        }

        const packet = {
          type: "chat",
          scope: "private",
          id: current.id,
          fromId: current.id,
          toId: String(recipient.person.id),
          name: current.name,
          avatar: current.avatar,
          message: messageText,
          sentAt,
        };
        try { ws.send(JSON.stringify(packet)); } catch (_) {}
        if (recipient.socket !== ws) {
          try { recipient.socket.send(JSON.stringify(packet)); } catch (_) {}
        }
        return;
      }

      // Group messages are the only messages broadcast to the whole room.
      this.broadcast({
        type: "chat",
        scope: "group",
        id: current.id,
        fromId: current.id,
        name: current.name,
        avatar: current.avatar,
        message: messageText,
        sentAt,
      });
      return;
    }

    if (data?.type === "chat-reaction") {
      const messageId = String(data.messageId || "").replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 120);
      const emoji = cleanText(data.emoji, 8);
      const allowed = new Set(["👍", "❤️", "😂", "😊", "😮"]);
      if (!messageId || !allowed.has(emoji)) return;
      const chatEnabled = (await this.ctx.storage.get("chatEnabled")) !== false;
      if (current.role === "student" && !chatEnabled) {
        try { ws.send(JSON.stringify({ type: "chat-blocked", message: "الشات مغلق من المدرّس." })); } catch (_) {}
        return;
      }
      this.broadcast({
        type: "chat-reaction",
        messageId,
        fromId: current.id,
        name: current.name,
        emoji,
        sentAt: Date.now(),
      });
      return;
    }

    if (data?.type === "chat-delete") {
      const messageId = String(data.messageId || "").replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 120);
      // A participant can delete only a message whose sender ID is their own.
      if (!messageId || !messageId.startsWith(`${current.id}:`)) return;
      this.broadcast({
        type: "chat-delete",
        messageId,
        fromId: current.id,
        deletedAt: Date.now(),
      });
      return;
    }

    if (data?.type === "reaction") {
      const emoji = cleanText(data.emoji, 8);

      if (!emoji) return;

      this.broadcast({
        type: "reaction",
        id: current.id,
        name: current.name,
        avatar: current.avatar,
        emoji,
        sentAt: Date.now(),
      });

      return;
    }

    if (data?.type === "state") {
      const now = Date.now();

      if (now - (current.updatedAt || 0) < 22) return;

      const player = {
        ...current,
        x: clampNumber(data.x, 0, WORLD_WIDTH, current.x),
        y: clampNumber(data.y, 0, WORLD_HEIGHT, current.y),
        dir: clampNumber(data.dir, 0, 3, current.dir),
        walk: clampNumber(data.walk, 0, 100000, current.walk),
        moving: !!data.moving,
        updatedAt: now,
      };

      ws.serializeAttachment(player);
      this.sessions.set(ws, player);

      this.broadcast({ type: "player", player }, ws);

      return;
    }

    if (data?.type === "media-state") {
      const mediaLocks = await this.ctx.storage.get("mediaLocks") || {};
      const roomPolicy = normalizeRoomMediaPolicy(await this.ctx.storage.get("roomMediaPolicy"));
      const audioLocked = current.role === "student" && isRoomMediaLocked(current.id, "audio", mediaLocks, roomPolicy);
      const videoLocked = current.role === "student" && isRoomMediaLocked(current.id, "video", mediaLocks, roomPolicy);
      const player = {
        ...current,
        audio: !!data.audio && !audioLocked,
        video: !!data.video && !videoLocked,
        audioLocked,
        videoLocked,
        updatedAt: Date.now(),
      };
      if ((!!data.audio && audioLocked) || (!!data.video && videoLocked)) {
        try { ws.send(JSON.stringify({ type: "teacher-media-policy", audioLocked, videoLocked, message: "المدرّس منع تشغيل هذه الوسيلة." })); } catch (_) {}
      }

      ws.serializeAttachment(player);
      this.sessions.set(ws, player);

      this.broadcast({ type: "player", player });

      await this._directoryPresence("update", player);

      return;
    }

    if (data?.type === "signal") {
      const targetId = cleanId(data.to);
      const payload = data.payload;

      if (
        !payload ||
        JSON.stringify(payload).length > 32_000
      ) return;

      const target = [...this.ctx.getWebSockets()].find((socket) => {
        const p =
          this.sessions.get(socket) || socket.deserializeAttachment();

        return p?.id === targetId;
      });

      if (target) {
        try {
          target.send(JSON.stringify({
            type: "signal",
            from: current.id,
            payload,
          }));
        } catch (_) {}
      }

      return;
    }

    if (data?.type === "board-pointer") {
      const board = await this.ctx.storage.get("boardState") || { open: false };
      const permissions = await this.ctx.storage.get("boardPermissions") || {};
      const allowedEditorIds = Array.isArray(permissions.allowedEditorIds) ? permissions.allowedEditorIds.map((id) => String(id)) : [];
      if (current.role !== "teacher" && (!board.open || !permissions.allowStudentEdit || !allowedEditorIds.includes(String(current.id)))) return;
      const active = !!data.active;
      const packet = {
        type: "board-pointer",
        id: current.id,
        name: current.name,
        active,
        laser: current.role === "teacher" && !!data.laser,
      };
      if (active) {
        const x = Number(data.x);
        const y = Number(data.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        packet.x = Math.max(-100000, Math.min(100000, x));
        packet.y = Math.max(-100000, Math.min(100000, y));
      }
      this.broadcast(packet, ws);
      return;
    }

    if (data?.type === "screen-pointer") {
      const activeShare = await this.ctx.storage.get("screenShareState") || { active: false };
      if (!activeShare.active || activeShare.ownerId !== current.id) return;
      const active = !!data.active;
      const packet = {
        type: "screen-pointer",
        id: current.id,
        name: current.name,
        active,
      };
      if (active) {
        const x = Number(data.x);
        const y = Number(data.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        packet.x = Math.max(0, Math.min(1, x));
        packet.y = Math.max(0, Math.min(1, y));
      }
      this.broadcast(packet, ws);
      return;
    }

    if (data?.type === "screen-share-state") {
      const activeShare = await this.ctx.storage.get("screenShareState") || { active: false };
      const boardPermissions = await this.ctx.storage.get("boardPermissions") || {
        allowStudentEdit: false,
        allowedEditorIds: [],
        allowStudentShare: false,
      allowedSharerIds: [],
      };
      const active = !!data.active;
      const allowedSharerIds = Array.isArray(boardPermissions.allowedSharerIds) ? boardPermissions.allowedSharerIds.map((id) => String(id)) : [];
      const studentCanShare = !!boardPermissions.allowStudentShare && allowedSharerIds.includes(String(current.id));

      if (active) {
        if (current.role !== "teacher" && !studentCanShare) {
          try { ws.send(JSON.stringify({ type: "screen-share-result", ok: false, message: "المدرّس لم يسمح لهذا الطالب بمشاركة الشاشة. الصلاحية للطلاب المحددين فقط." })); } catch (_) {}
          return;
        }
        // A student may share only after the teacher has opened the board.
        // Students are never allowed to open the shared board as a side effect of sharing.
        const currentBoard = await this.ctx.storage.get("boardState") || { open: false, data: null };
        if (current.role !== "teacher" && !currentBoard.open) {
          try { ws.send(JSON.stringify({ type: "screen-share-result", ok: false, message: "اطلب من المدرّس فتح السبورة أولًا قبل مشاركة الشاشة." })); } catch (_) {}
          return;
        }
        if (activeShare.active && activeShare.ownerId !== current.id) {
          try { ws.send(JSON.stringify({ type: "screen-share-result", ok: false, message: "هناك شخص آخر يشارك الشاشة حاليًا. انتظر حتى تنتهي المشاركة." })); } catch (_) {}
          return;
        }
        const streamId = cleanText(data.streamId, 160);
        if (!streamId) {
          try { ws.send(JSON.stringify({ type: "screen-share-result", ok: false, message: "تعذر تحديد بث الشاشة." })); } catch (_) {}
          return;
        }
        const nextShare = {
          active: true,
          ownerId: current.id,
          name: current.name,
          streamId,
          updatedAt: Date.now(),
        };
        await this.ctx.storage.put("screenShareState", nextShare);
        this.broadcast({ type: "screen-share-state", ...nextShare });

        // A screen share opens the shared board for everyone, if it was closed.
        const board = await this.ctx.storage.get("boardState") || { open: false, data: null };
        if (!board.open) {
          board.open = true;
          board.updatedAt = Date.now();
          await this.ctx.storage.put("boardState", board);
          this.broadcast({ type: "board-state", open: true, data: board.data, updatedAt: board.updatedAt });
          await this._directoryPresence("update", current, true);
        }
        try { ws.send(JSON.stringify({ type: "screen-share-result", ok: true, message: "بدأت مشاركة الشاشة عند كل الموجودين." })); } catch (_) {}
        return;
      }

      if (activeShare.active && activeShare.ownerId !== current.id && current.role !== "teacher") {
        try { ws.send(JSON.stringify({ type: "screen-share-result", ok: false, message: "يمكنك إيقاف مشاركتك أنت فقط." })); } catch (_) {}
        return;
      }
      if (activeShare.active) {
        const stopped = { active: false, ownerId: activeShare.ownerId, name: activeShare.name || "", updatedAt: Date.now() };
        await this.ctx.storage.put("screenShareState", stopped);
        this.broadcast({ type: "screen-share-state", ...stopped, message: "تم إيقاف مشاركة الشاشة." });
      }
      return;
    }

    if (data?.type === "board-presentation") {
      if (current.role !== "teacher") {
        try { ws.send(JSON.stringify({ type: "board-error", message: "عرض العناصر على الفصل متاح للمدرّس فقط." })); } catch (_) {}
        return;
      }
      const active = !!data.active;
      const indices = active && Array.isArray(data.indices)
        ? [...new Set(data.indices.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 0 && value < 5000))].slice(0, 120)
        : [];
      const requestedIndex = Number(data.index);
      const next = {
        active,
        indices,
        index: active && Number.isInteger(requestedIndex) ? Math.max(0, Math.min(requestedIndex, Math.max(0, indices.length - 1))) : 0,
        updatedAt: Date.now(),
        updatedBy: current.id,
      };
      await this.ctx.storage.put("boardPresentation", next);
      this.broadcast({ type: "board-presentation", ...next });
      return;
    }

    if (data?.type === "board-state") {
      const existing =
        await this.ctx.storage.get("boardState") || {
          open: false,
          data: null,
        };
      const isTeacher = current.role === "teacher";
      const boardPermissions = await this.ctx.storage.get("boardPermissions") || {
        allowStudentEdit: false,
        allowedEditorIds: [],
        allowStudentShare: false,
      allowedSharerIds: [],
      };
      const allowedEditorIds = Array.isArray(boardPermissions.allowedEditorIds)
        ? boardPermissions.allowedEditorIds.map((id) => String(id))
        : [];
      const studentCanEdit = !!boardPermissions.allowStudentEdit && allowedEditorIds.includes(String(current.id));
      if (!isTeacher && (!studentCanEdit || !existing.open)) {
        try { ws.send(JSON.stringify({ type: "board-error", message: "المدرّس لم يسمح لك بالتحكم في السبورة. الصلاحية للمدرّس والطلاب المحددين فقط." })); } catch (_) {}
        return;
      }

      // Students may update board content only; only the teacher can open or close it.
      const open = isTeacher ? !!data.open : !!existing.open;
      let boardData = existing.data;

      if (data.data !== undefined && data.data !== null) {
        let encoded;

        try {
          encoded = JSON.stringify(data.data);
        } catch {
          return;
        }

        if (encoded.length > MAX_BOARD_BYTES) {
          try {
            ws.send(JSON.stringify({
              type: "board-error",
              message: "السبورة كبيرة جدًا للمزامنة. قلّل الصور أو حجمها.",
            }));
          } catch (_) {}

          return;
        }

        boardData = data.data;
      }

      const next = {
        open,
        data: boardData,
        updatedBy: current.id,
        updatedAt: Date.now(),
      };

      await this.ctx.storage.put("boardState", next);

      this.broadcast({
        type: "board-state",
        open,
        data: boardData,
        updatedBy: current.id,
        updatedAt: next.updatedAt,
      });

      if (!open) {
        const stoppedPresentation = { active: false, indices: [], index: 0, updatedAt: Date.now(), updatedBy: current.id };
        await this.ctx.storage.put("boardPresentation", stoppedPresentation);
        this.broadcast({ type: "board-presentation", ...stoppedPresentation });
      }
      await this._directoryPresence("update", current, open);

      return;
    }
  }

  async alarm() {
    const scene = await this.ctx.storage.get("classroomScene");
    if (scene?.mode !== "break" || !Number.isFinite(Number(scene.endsAt))) return;

    const endsAt = Number(scene.endsAt);
    if (endsAt > Date.now()) {
      await this.ctx.storage.setAlarm(endsAt);
      return;
    }

    const nextScene = {
      mode: "explain",
      updatedAt: Date.now(),
      updatedBy: "system",
      breakEnded: true,
    };
    await this.ctx.storage.put("classroomScene", nextScene);
    this.broadcast({ type: "classroom-scene", ...nextScene });
  }

  async webSocketClose(ws) {
    await this.removeSocket(ws);
  }

  async webSocketError(ws) {
    await this.removeSocket(ws);
  }

  async removeSocket(ws, options = {}) {
    const requestId = cleanText(options?.requestId, 80);
    const acknowledge = () => {
      if (!requestId) return;
      try {
        ws.send(JSON.stringify({ type: "leave-ack", requestId, ok: true }));
      } catch (_) {}
    };

    const attachment = ws.deserializeAttachment();
    const player = this.sessions.get(ws) || attachment;

    // Explicit leave is idempotent. A close event may arrive after the leave
    // packet has already removed this socket.
    if (!player?.id || (attachment?.left && !this.sessions.has(ws))) {
      this.sessions.delete(ws);
      acknowledge();
      try { ws.close(1000, "player left"); } catch (_) {}
      return;
    }

    // An explicit leave removes every live socket carrying this player's ID,
    // not just the socket that happened to send the leave packet.
    const targetSockets = options.forceIdentity
      ? [...this.ctx.getWebSockets()].filter((socket) => {
          const person = this.sessions.get(socket) || socket.deserializeAttachment();
          return person?.id === player.id && !person?.left;
        })
      : [ws];

    if (!targetSockets.includes(ws)) targetSockets.push(ws);

    for (const socket of targetSockets) {
      const person = this.sessions.get(socket) || socket.deserializeAttachment();
      if (person?.id !== player.id) continue;

      try {
        socket.serializeAttachment({
          ...person,
          left: true,
          audio: false,
          video: false,
          moving: false,
        });
      } catch (_) {}
      this.sessions.delete(socket);
    }

    const sameIdentityStillOnline = [...this.ctx.getWebSockets()].some((socket) => {
      const other = this.sessions.get(socket) || socket.deserializeAttachment();
      return other?.id === player.id && !other?.left;
    });

    if (!sameIdentityStillOnline) {
      // Remove every visible trace of this participant from the room.
      this.broadcast({ type: "leave", id: player.id });
      this.broadcast({ type: "board-pointer", id: player.id, active: false });
      this.broadcast({ type: "screen-pointer", id: player.id, active: false });

      const activeShare = await this.ctx.storage.get("screenShareState");
      if (activeShare?.active && activeShare.ownerId === player.id) {
        const stopped = {
          active: false,
          ownerId: player.id,
          name: activeShare.name || "",
          updatedAt: Date.now(),
        };
        await this.ctx.storage.put("screenShareState", stopped);
        this.broadcast({
          type: "screen-share-state",
          ...stopped,
          message: "انتهت مشاركة الشاشة بعد خروج صاحبها.",
        });
      }

      const mediaLocks = await this.ctx.storage.get("mediaLocks") || {};
      if (Object.prototype.hasOwnProperty.call(mediaLocks, player.id)) {
        delete mediaLocks[player.id];
        await this.ctx.storage.put("mediaLocks", mediaLocks);
      }

      const anotherTeacher = [...this.ctx.getWebSockets()].some((socket) => {
        if (targetSockets.includes(socket)) return false;
        const person = this.sessions.get(socket) || socket.deserializeAttachment();
        return person?.role === "teacher" && !person?.left;
      });

      if (player.role === "teacher" && !anotherTeacher) {
        const board = await this.ctx.storage.get("boardState");

        if (board?.open) {
          board.open = false;
          board.updatedAt = Date.now();
          await this.ctx.storage.put("boardState", board);
          this.broadcast({
            type: "board-state",
            open: false,
            data: board.data,
            updatedAt: board.updatedAt,
          });
          const stoppedPresentation = { active: false, indices: [], index: 0, updatedAt: Date.now(), updatedBy: player.id };
          await this.ctx.storage.put("boardPresentation", stoppedPresentation);
          this.broadcast({ type: "board-presentation", ...stoppedPresentation });
        }
      }

      await this._directoryPresence(
        "leave",
        player,
        player.role === "teacher" && !anotherTeacher ? false : undefined
      );
    }

    // Confirm only after room state and directory presence have been updated.
    acknowledge();

    for (const socket of targetSockets) {
      try { socket.close(1000, "player left"); } catch (_) {}
    }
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
