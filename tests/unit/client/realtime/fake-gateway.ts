import type { AddressInfo } from "net";
import { WebSocketServer, type WebSocket } from "ws";

export const STATS = { reads: 2, dropped: 1, errors: 1, cost: 0.01, p50_ms: 12.5, fps: 4.0 };

export interface FakeGatewayOptions {
  redirect?: boolean;
  edgeFails?: boolean;
  openError?: string;
  maxFps?: number;
  edgeRedirect?: Record<string, unknown>;
  abortAfter?: number;
  queueForever?: boolean;
}

type Where = "gateway" | "edge" | "fallback";

/** A Realtime API stand-in: `gateway` queues and redirects to `edge`, which runs the session. Frame 2 is dropped, frame 3 errors. */
export class FakeGateway {
  readonly auth: Array<[Where, string]> = [];
  readonly paths: string[] = [];
  readonly creates: Record<string, unknown>[] = [];
  frames = 0;
  disconnects = 0;
  private servers: Record<"gateway" | "edge", WebSocketServer | null> = { gateway: null, edge: null };
  private readonly options: Required<Pick<FakeGatewayOptions, "redirect" | "maxFps">> & FakeGatewayOptions;

  constructor(options: FakeGatewayOptions = {}) {
    this.options = { redirect: true, maxFps: 20, ...options };
  }

  async start(): Promise<this> {
    for (const where of ["gateway", "edge"] as const) {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server.once("listening", resolve));
      server.on("connection", (socket, request) => {
        void this.handle(socket, where, request.url ?? "", String(request.headers.authorization));
      });
      this.servers[where] = server;
    }
    return this;
  }

  async stop(): Promise<void> {
    for (const server of Object.values(this.servers)) {
      if (!server) continue;
      for (const client of Array.from(server.clients)) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  url(which: "gateway" | "edge" = "gateway", query = ""): string {
    const port = (this.servers[which]?.address() as AddressInfo).port;
    return `ws://127.0.0.1:${port}/v1/ws${query}`;
  }

  private async handle(ws: WebSocket, server: "gateway" | "edge", path: string, auth: string) {
    const where: Where = path.includes("edge=none") ? "fallback" : server;
    this.auth.push([where, auth]);
    this.paths.push(path);
    const messages = inbox(ws);
    const create = JSON.parse(String(await messages.next()));
    this.creates.push(create);
    const send = (event: Record<string, unknown>) => ws.send(JSON.stringify(event));
    const o = this.options;
    if (o.openError) {
      send({ type: "error", error_type: o.openError, message: "nope", frame: null });
      return ws.close(1008);
    }
    if (o.queueForever) {
      send({ type: "session.queued", position: 1 });
      ws.once("close", () => (this.disconnects += 1));
      return;
    }
    if (where === "gateway" && o.redirect) {
      send({ type: "session.queued", position: 1, scope: "cluster" });
      send({
        type: "session.redirect",
        url: this.url("edge"),
        client_secret: "ek_edge",
        edge: "e1",
        region: "us-west",
        fallback: this.url("gateway", "?edge=none"),
      });
      return ws.close();
    }
    if (where === "edge" && o.edgeFails) return ws.close(1013);
    if (where === "edge" && o.edgeRedirect) {
      send({ type: "session.redirect", ...o.edgeRedirect });
      return ws.close();
    }
    send({ type: "session.created", session_id: "s1", max_fps: o.maxFps });
    for (;;) {
      const message = await messages.next();
      if (message === null) return;
      if (Buffer.isBuffer(message)) {
        if (o.abortAfter !== undefined && this.frames >= o.abortAfter) return ws.close(1011);
        send(this.replyTo());
      } else if (JSON.parse(message).type === "session.close") {
        send({ type: "session.stats", session_id: "s1", ...STATS });
        return ws.close();
      }
    }
  }

  private replyTo(): Record<string, unknown> {
    this.frames += 1;
    const n = this.frames;
    if (n === 2) return { type: "frame.dropped", frame: n, inflight: 1, reason: "busy" };
    if (n === 3) return { type: "error", error_type: "api_error", message: "x", frame: n };
    const text = JSON.stringify({ caption: `frame ${n}`, tags: ["cup", "desk"] });
    return {
      type: "realtime.delta.v1alpha",
      frame_id: n - 1,
      latency_ms: 12.5,
      content: { object: "img.transcribe.json", text },
    };
  }
}

function inbox(ws: WebSocket): { next(): Promise<Buffer | string | null> } {
  const queue: Array<Buffer | string | null> = [];
  const waiters: Array<(m: Buffer | string | null) => void> = [];
  const push = (m: Buffer | string | null) => {
    const waiter = waiters.shift();
    if (waiter) waiter(m);
    else queue.push(m);
  };
  ws.on("message", (raw, isBinary) => push(isBinary ? (raw as Buffer) : String(raw)));
  ws.on("close", () => push(null));
  return {
    next: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift() as Buffer | string | null)
        : new Promise((resolve) => waiters.push(resolve)),
  };
}
