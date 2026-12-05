import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { memberFromCookieHeader } from "./auth.js";

/**
 * Real-time push to logged-in members over socket.io.
 * Every socket joins a room per member, so one emit reaches all of that member's tabs and devices.
 * The path sits under /api so the existing reverse proxy rule for the API covers it.
 */
let io: Server | null = null;

export const SOCKET_PATH = "/api/socket.io";
const room = (memberId: string) => `member:${memberId}`;

export function attachRealtime(server: HttpServer) {
  io = new Server(server, {
    path: SOCKET_PATH,
    cors: { origin: (process.env.CORS_ORIGIN ?? "http://localhost:3000").split(","), credentials: true },
    serveClient: false,
  });

  // Same session cookie as the REST API: no cookie, no socket.
  io.use(async (socket, next) => {
    try {
      const member = await memberFromCookieHeader(socket.request.headers.cookie);
      if (!member) return next(new Error("unauthorized"));
      socket.data.memberId = member.id;
      next();
    } catch (err) {
      next(err as Error);
    }
  });

  io.on("connection", (socket) => {
    void socket.join(room(socket.data.memberId as string));
  });
  return io;
}

/** Sends an event to every open tab of one member. A no-op before the server starts (e.g. in the seed). */
export function emitToMember(memberId: string, event: string, payload: unknown) {
  io?.to(room(memberId)).emit(event, payload);
}

/** Disconnects a member's sockets, e.g. after they are suspended. */
export function disconnectMember(memberId: string) {
  io?.in(room(memberId)).disconnectSockets(true);
}

export function closeRealtime() {
  return new Promise<void>((resolve) => (io ? io.close(() => resolve()) : resolve()));
}
