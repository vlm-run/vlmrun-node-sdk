import { once } from "events";
import type { IncomingMessage } from "http";
import { WebSocketServer, type WebSocket } from "ws";

export const STATS = { reads: 2, dropped: 1, errors: 1, cost: 0.01, p50_ms: 12.5, fps: 4 };

interface FakeGatewayOptions {
  redirect?: boolean;
  edgeFails?: boolean;
  openError?: string;
  maxFps?: number;
  edgeRedirect?: Record<string, unknown>;
  /** Close abnormally on the frame after this many. */
  abortAfter?: number;
  queueForever?: boolean;
  /** Answer every frame with a reply. */
  allReply?: boolean;
  /** Never answer `session.close`. */
  ignoreClose?: boolean;
  /** Send this session-level error, then close, on the first frame. */
  sessionError?: Record<string, unknown>;
  /** Refuse the websocket upgrade with this HTTP status. */
  httpStatus?: number;
}

/**
 * A Realtime API stand-in: `gateway` queues and redirects to `edge`, which runs
 * the session. Frame 2 is dropped, frame 3 errors, every other frame gets a
 * caption + tags reply.
 */
export class FakeGateway {
  readonly paths: string[] = [];
  readonly auth: Array<[string, string | undefined]> = [];
  readonly creates: Record<string, unknown>[] = [];
  readonly images: Buffer[] = [];
  disconnects = 0;
  private servers: Record<string, WebSocketServer> = {};

  constructor(private readonly options: FakeGatewayOptions = {}) {}

  async start(): Promise<this> {
    for (const where of ["gateway", "edge"]) {
      const { httpStatus } = this.options;
      const server = new WebSocketServer({
        host: "127.0.0.1",
        port: 0,
        verifyClient: httpStatus ? (_info, reply) => reply(false, httpStatus) : undefined,
      });
      server.on("connection", (ws, request) => this.handle(ws, request, where));
      await once(server, "listening");
      this.servers[where] = server;
    }
    return this;
  }

  async stop(): Promise<void> {
    for (const server of Object.values(this.servers)) {
      server.clients.forEach((client) => client.terminate());
      await new Promise((resolve) => server.close(resolve));
    }
  }

  url(where = "gateway", query = ""): string {
    const { port } = this.servers[where].address() as { port: number };
    return `ws://127.0.0.1:${port}/v1/ws${query}`;
  }

  private handle(ws: WebSocket, request: IncomingMessage, server: string): void {
    const where = request.url?.includes("edge=none") ? "fallback" : server;
    this.auth.push([where, request.headers.authorization]);
    this.paths.push(request.url ?? "");
    ws.on("close", () => {
      this.disconnects += 1;
    });
    ws.on("message", (raw: Buffer, isBinary) => {
      if (isBinary) {
        this.onFrame(ws, raw);
        return;
      }
      const message = JSON.parse(String(raw));
      if (message.type === "session.create") {
        this.creates.push(message);
        this.onCreate(ws, where);
      } else if (message.type === "session.close" && !this.options.ignoreClose) {
        send(ws, { type: "session.stats", session_id: "s1", ...STATS });
        ws.close();
      }
    });
  }

  private onCreate(ws: WebSocket, where: string): void {
    const { options } = this;
    if (options.openError) {
      send(ws, { type: "error", error_type: options.openError, message: "nope", frame: null });
      ws.close(1008);
    } else if (options.queueForever) {
      send(ws, { type: "session.queued", position: 1 });
    } else if (where === "gateway" && options.redirect !== false) {
      send(ws, { type: "session.queued", position: 1, scope: "cluster" });
      send(ws, {
        type: "session.redirect",
        url: this.url("edge"),
        client_secret: "ek_edge",
        edge: "e1",
        region: "us-west",
        fallback: this.url("gateway", "?edge=none"),
      });
      ws.close();
    } else if (where === "edge" && options.edgeFails) {
      ws.close(1013);
    } else if (where === "edge" && options.edgeRedirect) {
      send(ws, { type: "session.redirect", ...options.edgeRedirect });
      ws.close();
    } else {
      send(ws, { type: "session.created", session_id: "s1", max_fps: options.maxFps ?? 20 });
    }
  }

  private onFrame(ws: WebSocket, image: Buffer): void {
    const { abortAfter, sessionError, allReply } = this.options;
    if (sessionError) {
      send(ws, { type: "error", ...sessionError });
      ws.close(1008);
      return;
    }
    if (abortAfter !== undefined && this.images.length >= abortAfter) {
      ws.close(1011);
      return;
    }
    this.images.push(image);
    const n = this.images.length;
    if (n === 2 && !allReply) {
      send(ws, { type: "frame.dropped", frame: n, inflight: 1, reason: "busy" });
    } else if (n === 3 && !allReply) {
      send(ws, { type: "error", error_type: "api_error", message: "x", frame: n });
    } else {
      send(ws, {
        type: "realtime.delta.v1alpha",
        frame_id: n - 1,
        latency_ms: 12.5,
        content: {
          object: "img.transcribe.json",
          text: JSON.stringify({ caption: `frame ${n}`, tags: ["cup", "desk"] }),
        },
      });
    }
  }
}

function send(ws: WebSocket, event: Record<string, unknown>): void {
  ws.send(JSON.stringify(event));
}
