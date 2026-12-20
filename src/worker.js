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

function cleanId(value) {
  const id = String(value || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return id || crypto.randomUUID();
}

function cleanName(value) {
  return String(value || "لاعب").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, MAX_NAME_LENGTH) || "لاعب";
}

function cleanText(value, max = 50) {
  return String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max);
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

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function publicQuizState(state) {
  if (!state?.active || !Array.isArray(state.questions)) return null;
  return {
    quizId: state.quizId,
    duration: state.duration,
    questions: state.questions.map((q) => ({
      text: q.text,
      options: q.options,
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

    if (url.pathname === "/health") {
      return json({
        ok: true,
        service: "ZOOM LIBRARY classroom",
        transport: "websocket",
        rooms: true,
        media: "webrtc-signalling",
      });
    }

    if (url.pathname === "/api/rooms" && request.method === "GET") {
      const response = await directoryRequest(env, "/list", undefined, "GET");
      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    }

    if (url.pathname === "/api/rooms" && request.method === "POST") {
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

    if (url.pathname === "/api/rooms/delete" && request.method === "POST") {
      let body;
      try { body = await request.json(); }
      catch { return json({ error: "بيانات الحذف غير صالحة." }, 400); }
      const response = await directoryRequest(env, "/delete", body);
      return new Response(response.body, { status: response.status, headers: response.headers });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket upgrade required", { status: 426 });
      }

      const room = cleanRoom(url.searchParams.get("room"));
      const role = url.searchParams.get("role") === "teacher"
        ? "teacher"
        : "student";

      if (!room) {
        return json({ error: "رمز الغرفة غير صالح." }, 400);
      }

      let auth;

      try {
        const authResponse = await directoryRequest(env, "/authorize", {
          room,
          role,
          ownerToken: url.searchParams.get("owner") || "",
        });

        auth = await authResponse.json();

        if (!authResponse.ok || !auth.ok) {
          return json({
            error: auth.error || "الغرفة غير موجودة أو لا تملك صلاحية المدرّس.",
          }, 403);
        }
      } catch {
        return json({
          error: "تعذر التحقق من الغرفة. حاول مرة أخرى.",
        }, 503);
      }

      const headers = new Headers(request.headers);
      headers.set("x-zoom-verified-role", role);

      const verifiedRequest = new Request(request, { headers });
      const id = env.GAME_ROOMS.idFromName(room);

      return env.GAME_ROOMS.get(id).fetch(verifiedRequest);
    }

    return env.ASSETS.fetch(request);
  },
};

/** One durable room coordinates movement, classroom presence, whiteboard state and WebRTC signalling. */
export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.env = env;
    this.sessions = new Map();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();
      if (attachment?.id) this.sessions.set(ws, attachment);
    }

    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("ping", "pong")
      );
    } catch (_) {
      // Optional helper on older runtimes.
    }
  }

  async _directoryFetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/directory/list" && request.method === "GET") {
      const records = await this.ctx.storage.list({ prefix: "room:" });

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
        }))
        .sort((a, b) => b.createdAt - a.createdAt);

      return json({ ok: true, rooms });
    }

    if (url.pathname === "/directory/create" && request.method === "POST") {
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

      if (!/^[a-z0-9_-]{4,24}$/.test(code) || !title || ownerToken.length < 30) {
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

    if (url.pathname === "/directory/delete" && request.method === "POST") {
      let data;
      try { data = await request.json(); }
      catch { return json({ error: "بيانات غير صالحة." }, 400); }
      const code = cleanRoom(data.code);
      const key = `room:${code}`;
      const room = await this.ctx.storage.get(key);
      if (!room) return json({ error: "الفصل غير موجود أو تم حذفه بالفعل." }, 404);
      if (!data.ownerToken || String(data.ownerToken) !== room.ownerToken) {
        return json({ error: "لا تملك صلاحية حذف هذا الفصل." }, 403);
      }
      await this.ctx.storage.delete(key);
      try {
        const roomId = this.env.GAME_ROOMS.idFromName(code);
        await this.env.GAME_ROOMS.get(roomId).fetch(new Request("https://room.internal/close-room", { method: "POST" }));
      } catch (_) {}
      return json({ ok: true, deleted: code });
    }

    if (url.pathname === "/directory/authorize" && request.method === "POST") {
      let data;

      try {
        data = await request.json();
      } catch {
        return json({ error: "بيانات غير صالحة." }, 400);
      }

      const code = cleanRoom(data.room);
      const role = data.role === "teacher" ? "teacher" : "student";
      const room = await this.ctx.storage.get(`room:${code}`);

      if (!room) {
        return json({
          error: "الفصل غير موجود. اطلب من المدرّس إنشاءه أولًا.",
        }, 404);
      }

      if (role === "teacher" && (
        !data.ownerToken || data.ownerToken !== room.ownerToken
      )) {
        return json({
          error: "رمز المدرّس غير صحيح على هذا الجهاز. استخدم حساب المدرّس الذي أنشأ الفصل.",
        }, 403);
      }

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

    if (url.pathname === "/directory/presence" && request.method === "POST") {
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
      } else if (data.event === "join" || data.event === "update") {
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
        .some((player) => player.role === "teacher");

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
    } catch (_) {
      // Live play continues if the directory is temporarily unavailable.
    }
  }

  async fetch(request) {
    const internalUrl = new URL(request.url);

    if (internalUrl.pathname.startsWith("/directory/")) {
      return this._directoryFetch(request);
    }
    if (internalUrl.pathname === "/close-room" && request.method === "POST") {
      this.broadcast({ type: "room-deleted", message: "قام المدرّس بحذف هذا الفصل." });
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(4001, "room deleted"); } catch (_) {}
      }
      this.sessions.clear();
      return json({ ok: true });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const url = new URL(request.url);

    const role = request.headers.get("x-zoom-verified-role") === "teacher"
      ? "teacher"
      : "student";

    const liveSockets = this.ctx.getWebSockets();

    if (liveSockets.length >= MAX_PLAYERS_PER_ROOM) {
      return json({ error: "الفصل ممتلئ حاليًا (32 شخصًا)." }, 429);
    }

    const player = {
      id: cleanId(url.searchParams.get("id")),
      name: cleanName(url.searchParams.get("name")),
      role,
      avatar: cleanText(url.searchParams.get("avatar"), 8) || "🙂",
      room: cleanRoom(url.searchParams.get("room")),
      x: clampNumber(url.searchParams.get("x"), 0, WORLD_WIDTH, 800),
      y: clampNumber(url.searchParams.get("y"), 0, WORLD_HEIGHT, 650),
      dir: clampNumber(url.searchParams.get("dir"), 0, 3, 0),
      walk: 0,
      moving: false,
      audio: false,
      video: false,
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

    const players = [...this.sessions.values()].map((p) => ({ ...p }));
    const quizState = await this.ctx.storage.get("quizState");

    try {
      server.send(JSON.stringify({
        type: "snapshot",
        players,
        board: boardState,
        quiz: publicQuizState(quizState),
        quizReports: role === "teacher" && quizState?.students
          ? Object.values(quizState.students).filter((student) => student.status !== "playing")
              .map((student) => quizStudentReport(student, quizState.questions.length))
          : [],
      }));
    } catch (_) {}

    this.broadcast({ type: "player", player }, server);

    await this._directoryPresence("join", player, boardState.open);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(ws, message) {
    const current = this.sessions.get(ws) || ws.deserializeAttachment();
    if (!current?.id) return;

    let data;

    try {
      const raw = typeof message === "string"
        ? message
        : new TextDecoder().decode(message);

      if (raw.length > 1_000_000) return;

      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (data?.type === "quiz-start") {
      if (current.role !== "teacher") return;

      const sourceQuestions = Array.isArray(data.questions) ? data.questions.slice(0, 30) : [];
      const questions = [];

      for (const item of sourceQuestions) {
        const text = cleanText(item?.text, 240);
        const options = Array.isArray(item?.options)
          ? item.options.slice(0, 4).map((value) => cleanText(value, 100))
          : [];
        const correct = Number(item?.correct);

        if (!text || options.length !== 4 || options.some((value) => !value) ||
            !Number.isInteger(correct) || correct < 0 || correct > 3) continue;

        questions.push({ text, options, correct });
      }

      if (!questions.length) {
        try { ws.send(JSON.stringify({ type: "quiz-error", message: "أضف سؤالًا واحدًا على الأقل مع 4 اختيارات وإجابة صحيحة." })); } catch (_) {}
        return;
      }

      const duration = clampNumber(data.duration, 5, 90, 20);
      const quizState = {
        quizId: crypto.randomUUID(),
        active: true,
        duration,
        questions,
        students: {},
        startedAt: Date.now(),
      };

      await this.ctx.storage.put("quizState", quizState);
      this.broadcast({ type: "quiz-start", quiz: publicQuizState(quizState) });
      return;
    }

    if (data?.type === "quiz-stop") {
      if (current.role !== "teacher") return;
      const quizState = await this.ctx.storage.get("quizState");
      if (quizState) {
        quizState.active = false;
        quizState.stoppedAt = Date.now();
        await this.ctx.storage.put("quizState", quizState);
      }
      this.broadcast({ type: "quiz-stop", message: "أوقف المدرّس التحدي." });
      return;
    }

    if (data?.type === "quiz-question-shown") {
      if (current.role !== "student") return;
      const quizState = await this.ctx.storage.get("quizState");
      if (!quizState?.active || data.quizId !== quizState.quizId) return;

      const questionIndex = Number(data.questionIndex);
      if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= quizState.questions.length) return;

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
      if (student.status !== "playing" || questionIndex !== student.nextIndex) return;

      student.name = current.name;
      student.avatar = current.avatar;
      student.deadline = Date.now() + quizState.duration * 1000;
      quizState.students[current.id] = student;
      await this.ctx.storage.put("quizState", quizState);
      return;
    }

    if (data?.type === "quiz-answer") {
      if (current.role !== "student") return;
      const quizState = await this.ctx.storage.get("quizState");
      if (!quizState?.active || data.quizId !== quizState.quizId) return;

      const questionIndex = Number(data.questionIndex);
      if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= quizState.questions.length) return;

      quizState.students ||= {};
      const student = quizState.students[current.id];
      if (!student || student.status !== "playing" || questionIndex !== student.nextIndex || !student.deadline) return;

      const timedOut = !!data.timeout || Date.now() > student.deadline + 250;
      const choice = Number(data.choice);
      const correct = !timedOut && Number.isInteger(choice) && choice >= 0 && choice < 4 &&
        choice === quizState.questions[questionIndex].correct;

      if (correct) student.score += 10;
      else student.lives = Math.max(0, student.lives - 1);

      student.nextIndex += 1;
      student.deadline = 0;
      const lost = student.lives <= 0;
      const completed = student.nextIndex >= quizState.questions.length;
      if (lost) student.status = "lost";
      else if (completed) student.status = "finished";

      const result = {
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
      };

      if (student.status !== "playing") student.finishedAt = Date.now();
      quizState.students[current.id] = student;
      await this.ctx.storage.put("quizState", quizState);

      try { ws.send(JSON.stringify(result)); } catch (_) {}

      const report = quizStudentReport(student, quizState.questions.length);
      const teacherPayload = student.status === "playing"
        ? { type: "quiz-progress", report }
        : { type: "quiz-report", report };

      for (const socket of this.ctx.getWebSockets()) {
        const person = this.sessions.get(socket) || socket.deserializeAttachment();
        if (person?.role === "teacher") {
          try { socket.send(JSON.stringify(teacherPayload)); } catch (_) {}
        }
      }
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
      const player = {
        ...current,
        audio: !!data.audio,
        video: !!data.video,
        updatedAt: Date.now(),
      };

      ws.serializeAttachment(player);
      this.sessions.set(ws, player);

      this.broadcast({ type: "player", player });

      await this._directoryPresence("update", player);
      return;
    }

    if (data?.type === "signal") {
      const targetId = cleanId(data.to);
      const payload = data.payload;

      if (!payload || JSON.stringify(payload).length > 32_000) return;

      const target = [...this.ctx.getWebSockets()].find((socket) => {
        const player = this.sessions.get(socket) || socket.deserializeAttachment();
        return player?.id === targetId;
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

    if (data?.type === "chat") {
      const message = cleanText(data.message, 280);
      if (!message) return;
      this.broadcast({ type: "chat", id: current.id, name: current.name, avatar: current.avatar, message, sentAt: Date.now() });
      return;
    }

    if (data?.type === "reaction") {
      const emoji = cleanText(data.emoji, 8);
      if (!emoji) return;
      this.broadcast({ type: "reaction", id: current.id, name: current.name, avatar: current.avatar, emoji, sentAt: Date.now() });
      return;
    }

    if (data?.type === "board-state") {
      if (current.role !== "teacher") return;

      const existing = await this.ctx.storage.get("boardState") || {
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
    const player = this.sessions.get(ws) || ws.deserializeAttachment();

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
        player.role === "teacher" && !anotherTeacher ? false : undefined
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
