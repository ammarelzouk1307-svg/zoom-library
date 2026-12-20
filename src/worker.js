import { DurableObject } from "cloudflare:workers";

const WORLD_WIDTH = 1600;
const WORLD_HEIGHT = 900;
const MAX_PLAYERS_PER_ROOM = 32;
const MAX_NAME_LENGTH = 16;
const MAX_BOARD_BYTES = 850_000;
const DIRECTORY_ID = "zoom-library-directory-v1";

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

function publicQuizState(state) {
  if (!state?.active || !Array.isArray(state.questions)) return null;

  return {
    quizId: state.quizId,
    phase: state.phase || "ready",
    duration: state.duration,
    questions: state.questions.map((question) => ({
      text: question.text,
      options: question.options,
    })),
  };
}

function quizStudentReport(student, total) {
  return {
    studentId: student.id,
    name: student.name,
    avatar: student.avatar,
    status: student.status,
    score: student.score,
    lives: student.lives,
    answered: student.nextIndex,
    total,
    finishedAt: student.finishedAt || null,
  };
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
        this.sessions.set(ws, attachment);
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
        .map((room) => ({
          code: room.code,
          title: room.title,
          teacherName: room.teacherName,
          teacherAvatar: room.teacherAvatar,
          createdAt: room.createdAt,
          teacherOnline: !!room.teacherOnline,
          activeCount: Object.keys(room.activePlayers || {}).length,
          boardOpen: !!room.boardOpen,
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

      if (
        !/^[a-z0-9_-]{4,24}$/.test(code) ||
        !title ||
        ownerToken.length < 30
      ) {
        return json({
          error: "أكمل اسم الفصل، ورمز الغرفة، وبيانات المدرّس.",
        }, 400);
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
      const room = await this.ctx.storage.get(key);

      if (!room) return json({ ok: false }, 404);

      room.activePlayers ||= {};

      const id = cleanId(data.id);

      if (data.event === "leave") {
        delete room.activePlayers[id];
      } else if (
        data.event === "join" ||
        data.event === "update"
      ) {
        room.activePlayers[id] = {
          id,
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
        try { socket.close(4004, "teacher session replaced"); } catch (_) {}
        this.sessions.delete(socket);
        replacedTeacherSockets.push(socket);
        try { this.broadcast({ type: "leave", id: person.id }, socket); } catch (_) {}
        await this._directoryPresence("leave", person, false);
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
    const playerLocks = role === "student" ? (roomMediaLocks[requestedPlayerId] || {}) : {};
    const player = {
      id: requestedPlayerId,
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
      audioLocked: !!playerLocks.audio,
      videoLocked: !!playerLocks.video,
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

    const quizState = await this.ctx.storage.get("quizState");
    const chatEnabled = (await this.ctx.storage.get("chatEnabled")) !== false;

    const players = [...this.sessions.values()]
      .map((p) => ({ ...p }));

    const quizReports =
      role === "teacher" && quizState?.students
        ? Object.values(quizState.students).map((student) =>
            quizStudentReport(student, quizState.questions.length)
          )
        : [];

    try {
      server.send(JSON.stringify({
        type: "snapshot",
        players,
        board: boardState,
        quiz: publicQuizState(quizState),
        quizReports,
        chatEnabled,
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

    if (!current?.id) return;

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

    if (data?.type === "teacher-control") {
      if (current.role !== "teacher") return;
      const action = String(data.action || "");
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
        const updated = { ...person, audioLocked: !!locks[targetId].audio, videoLocked: !!locks[targetId].video };
        if (kind === "audio" && locked) updated.audio = false;
        if (kind === "video" && locked) updated.video = false;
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
        const target = [...this.ctx.getWebSockets()].find((socket) => {
          const person = this.sessions.get(socket) || socket.deserializeAttachment();
          return person?.id === targetId && person?.role === "student";
        });
        if (target) {
          try { target.send(JSON.stringify({ type: "teacher-kicked", message: "قام المدرّس بإخراجك من الفصل." })); } catch (_) {}
          try { target.close(4003, "removed by teacher"); } catch (_) {}
        }
        return;
      }
      return;
    }

    if (data?.type === "quiz-start") {
      if (current.role !== "teacher") {
        try { ws.send(JSON.stringify({ type: "quiz-error", message: "إنشاء الأسئلة متاح لمدرّس الفصل فقط." })); } catch (_) {}
        return;
      }

      const questions = [];
      const sourceQuestions = Array.isArray(data.questions)
        ? data.questions.slice(0, 30)
        : [];

      for (const item of sourceQuestions) {
        const text = cleanText(item?.text, 240);

        const options = Array.isArray(item?.options)
          ? item.options.slice(0, 4).map((option) =>
              cleanText(option, 100)
            )
          : [];

        const correct = Number(item?.correct);

        if (
          !text ||
          options.length !== 4 ||
          options.some((option) => !option) ||
          !Number.isInteger(correct) ||
          correct < 0 ||
          correct > 3
        ) continue;

        questions.push({ text, options, correct });
      }

      if (!questions.length) {
        try {
          ws.send(JSON.stringify({
            type: "quiz-error",
            message: "أضف سؤالًا واحدًا على الأقل مع 4 اختيارات وإجابة صحيحة.",
          }));
        } catch (_) {}

        return;
      }

      const quizState = {
        quizId: crypto.randomUUID(),
        active: true,
        phase: "ready",
        duration: clampNumber(data.duration, 5, 90, 20),
        questions,
        students: {},
        startedAt: Date.now(),
      };

      await this.ctx.storage.put("quizState", quizState);

      this.broadcast({
        type: "quiz-ready",
        quiz: publicQuizState(quizState),
      });
      try {
        ws.send(JSON.stringify({
          type: "quiz-started",
          quizId: quizState.quizId,
          questionCount: questions.length,
        }));
      } catch (_) {}

      return;
    }

    if (data?.type === "quiz-join") {
      if (current.role !== "student") {
        try { ws.send(JSON.stringify({ type: "quiz-join-rejected", message: "دخول التحدي متاح للطلاب فقط." })); } catch (_) {}
        return;
      }

      const quizState = await this.ctx.storage.get("quizState");
      if (!quizState?.active || data.quizId !== quizState.quizId) {
        try { ws.send(JSON.stringify({ type: "quiz-join-rejected", message: "التحدي لم يعد متاحًا. اطلب من المدرّس إرساله من جديد.", clearInvite: true })); } catch (_) {}
        return;
      }

      quizState.students ||= {};
      let student = quizState.students[current.id];
      if (student && student.status !== "playing") {
        try { ws.send(JSON.stringify({ type: "quiz-join-rejected", message: "لقد أنهيت هذا التحدي بالفعل. انتظر تحديًا جديدًا من المدرّس.", clearInvite: true })); } catch (_) {}
        return;
      }

      if (!student) {
        student = {
          id: current.id,
          quizId: quizState.quizId,
          name: current.name,
          avatar: current.avatar,
          nextIndex: 0,
          lives: 3,
          score: 0,
          status: "playing",
          results: [],
          deadline: 0,
          joinedAt: Date.now(),
        };
      } else {
        student.name = current.name;
        student.avatar = current.avatar;
        student.quizId = quizState.quizId;
      }

      quizState.students[current.id] = student;
      await this.ctx.storage.put("quizState", quizState);

      try {
        ws.send(JSON.stringify({
          type: "quiz-joined",
          quiz: publicQuizState(quizState),
          progress: {
            nextIndex: student.nextIndex || 0,
            lives: student.lives ?? 3,
            score: student.score || 0,
          },
        }));
      } catch (_) {}

      const progress = {
        type: "quiz-progress",
        report: quizStudentReport(student, quizState.questions.length),
      };
      for (const socket of this.ctx.getWebSockets()) {
        const person = this.sessions.get(socket) || socket.deserializeAttachment();
        if (person?.role === "teacher") {
          try { socket.send(JSON.stringify(progress)); } catch (_) {}
        }
      }
      return;
    }

    if (data?.type === "quiz-stop") {
      if (current.role !== "teacher") return;

      const quizState = await this.ctx.storage.get("quizState");

      if (quizState) {
        quizState.active = false;
        quizState.phase = "stopped";
        quizState.stoppedAt = Date.now();

        await this.ctx.storage.put("quizState", quizState);
      }

      this.broadcast({
        type: "quiz-stop",
        message: "أوقف المدرّس التحدي.",
      });

      return;
    }

    if (data?.type === "quiz-question-shown") {
      if (current.role !== "student") return;

      const quizState = await this.ctx.storage.get("quizState");

      if (
        !quizState?.active ||
        data.quizId !== quizState.quizId
      ) return;

      const questionIndex = Number(data.questionIndex);

      if (
        !Number.isInteger(questionIndex) ||
        questionIndex < 0 ||
        questionIndex >= quizState.questions.length
      ) return;

      quizState.students ||= {};

      let student = quizState.students[current.id];

      if (!student) {
        student = {
          id: current.id,
          name: current.name,
          avatar: current.avatar,
          nextIndex: 0,
          lives: 3,
          score: 0,
          status: "playing",
          results: [],
        };
      }

      if (
        student.status !== "playing" ||
        (student.quizId && student.quizId !== quizState.quizId) ||
        questionIndex !== student.nextIndex
      ) return;

      student.quizId = quizState.quizId;
      student.name = current.name;
      student.avatar = current.avatar;
      student.deadline =
        Date.now() + quizState.duration * 1000;

      quizState.phase = "active";
      quizState.students[current.id] = student;

      await this.ctx.storage.put("quizState", quizState);

      const progress = {
        type: "quiz-progress",
        report: quizStudentReport(student, quizState.questions.length),
      };
      for (const socket of this.ctx.getWebSockets()) {
        const person = this.sessions.get(socket) || socket.deserializeAttachment();
        if (person?.role === "teacher") {
          try { socket.send(JSON.stringify(progress)); } catch (_) {}
        }
      }
      return;
    }

    if (data?.type === "quiz-answer") {
      if (current.role !== "student") return;

      const quizState = await this.ctx.storage.get("quizState");

      if (
        !quizState?.active ||
        data.quizId !== quizState.quizId
      ) return;

      const questionIndex = Number(data.questionIndex);

      if (
        !Number.isInteger(questionIndex) ||
        questionIndex < 0 ||
        questionIndex >= quizState.questions.length
      ) return;

      quizState.students ||= {};

      const student = quizState.students[current.id];

      if (
        !student ||
        student.status !== "playing" ||
        (student.quizId && student.quizId !== quizState.quizId) ||
        questionIndex !== student.nextIndex ||
        !student.deadline
      ) return;

      const timedOut =
        !!data.timeout || Date.now() > student.deadline + 500;

      const choice = Number(data.choice);

      const correct =
        !timedOut &&
        Number.isInteger(choice) &&
        choice >= 0 &&
        choice < 4 &&
        choice === quizState.questions[questionIndex].correct;

      if (correct) {
        student.score += 10;
      } else {
        student.lives = Math.max(0, student.lives - 1);
      }

      student.results ||= [];

      student.results.push({
        questionIndex,
        correct,
        timedOut,
        answeredAt: Date.now(),
      });

      student.nextIndex += 1;
      student.deadline = 0;

      if (student.lives <= 0) {
        student.status = "lost";
      } else if (student.nextIndex >= quizState.questions.length) {
        student.status = "finished";
      }

      if (student.status !== "playing") {
        student.finishedAt = Date.now();
      }

      quizState.students[current.id] = student;

      await this.ctx.storage.put("quizState", quizState);

      try {
        ws.send(JSON.stringify({
          type: "quiz-answer-result",
          quizId: quizState.quizId,
          questionIndex,
          correct,
          timedOut,
          lives: student.lives,
          score: student.score,
          nextIndex: student.nextIndex,
          total: quizState.questions.length,
          status: student.status,
        }));
      } catch (_) {}

      const report = quizStudentReport(
        student,
        quizState.questions.length
      );

      const teacherPayload =
        student.status === "playing"
          ? { type: "quiz-progress", report }
          : { type: "quiz-report", report };

      for (const socket of this.ctx.getWebSockets()) {
        const person =
          this.sessions.get(socket) || socket.deserializeAttachment();

        if (person?.role === "teacher") {
          try {
            socket.send(JSON.stringify(teacherPayload));
          } catch (_) {}
        }
      }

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

      this.broadcast({
        type: "chat",
        id: current.id,
        name: current.name,
        avatar: current.avatar,
        message: messageText,
        sentAt: Date.now(),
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
      const locks = current.role === "student" ? (mediaLocks[current.id] || {}) : {};
      const player = {
        ...current,
        audio: !!data.audio && !locks.audio,
        video: !!data.video && !locks.video,
        audioLocked: !!locks.audio,
        videoLocked: !!locks.video,
        updatedAt: Date.now(),
      };
      if ((!!data.audio && locks.audio) || (!!data.video && locks.video)) {
        try { ws.send(JSON.stringify({ type: "teacher-media-policy", audioLocked: !!locks.audio, videoLocked: !!locks.video, message: "المدرّس منع تشغيل هذه الوسيلة." })); } catch (_) {}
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

    if (data?.type === "board-state") {
      if (current.role !== "teacher") return;

      const existing =
        await this.ctx.storage.get("boardState") || {
          open: false,
          data: null,
        };

      const open = !!data.open;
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
        updatedAt: Date.now(),
      };

      await this.ctx.storage.put("boardState", next);

      this.broadcast({
        type: "board-state",
        open,
        data: boardData,
        updatedAt: next.updatedAt,
      });

      await this._directoryPresence("update", current, open);

      return;
    }
  }

  async webSocketClose(ws) {
    await this.removeSocket(ws);
  }

  async webSocketError(ws) {
    await this.removeSocket(ws);
  }

  async removeSocket(ws) {
    const player =
      this.sessions.get(ws) || ws.deserializeAttachment();

    this.sessions.delete(ws);

    if (player?.id) {
      this.broadcast({
        type: "leave",
        id: player.id,
      });

      const anotherTeacher = [...this.sessions.values()]
        .some((p) => p.role === "teacher");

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
        }
      }

      await this._directoryPresence(
        "leave",
        player,
        player.role === "teacher" && !anotherTeacher
          ? false
          : undefined
      );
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
