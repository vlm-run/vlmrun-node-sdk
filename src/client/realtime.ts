/**
 * VLM Run Realtime API: stream frames over `WS /v1/ws` on the gateway and get a reply per frame.
 */

import type { ZodType } from "zod";
import { Client } from "./base_requestor";
import { ConfigurationError, DependencyError, RealtimeError } from "./exceptions";
import { convertToJsonSchema } from "../utils/utils";

/** The Realtime API socket path on the gateway. */
export const REALTIME_PATH = "/ws";

const MAX_REPLIES = 256;
const CLOSE_TIMEOUT_MS = 5_000;

/** An edge cluster for a session; `none` keeps it on the gateway. */
export type RealtimeEdge = "none" | "us-west" | "us-east";

/** A region for a session. */
export type RealtimeRegion = "us-west" | "us-central" | "us-east";

/** A frame: encoded image bytes (e.g. JPEG), or an image file path. */
export type RealtimeFrame = Buffer | Uint8Array | ArrayBuffer | string;

/** Options for {@link Realtime.connect}. Unset values take the API's defaults. */
export interface RealtimeConnectOptions {
  /** Model method. Defaults to the model's default method. */
  method?: string;
  /** Text sent with every frame. */
  prompt?: string;
  /** A Zod schema, or a `json_schema` response format. */
  responseFormat?: ZodType | Record<string, unknown>;
  /** Frames per second to send. Defaults to, and is capped at, the session's `max_fps`. */
  fps?: number;
  /** An edge cluster to serve the session, or `"none"` to stay on the gateway. Defaults to the nearest edge with room. */
  edge?: RealtimeEdge;
  /** A region to serve the session in. Defaults to the nearest. */
  region?: RealtimeRegion;
  /** Other `session.create` fields, sent verbatim (`max_tokens`, `method_params`, ...). */
  extraBody?: Record<string, unknown>;
  /** Aborts the open, including a wait in the session queue. */
  signal?: AbortSignal;
}

/** The `session.stats` event. */
export interface RealtimeStats {
  reads?: number;
  dropped?: number;
  errors?: number;
  cost?: number;
  p50_ms?: number;
  p95_ms?: number;
  fps?: number;
  [key: string]: unknown;
}

type WsModule = typeof import("ws");
type Socket = import("ws");
type Event = Record<string, any>;
type Incoming = { event: Event } | { closed: { code: number; reason: string } };

/**
 * Return the Realtime API socket for a gateway URL, e.g. `wss://gateway.vlm.run/v1/ws`.
 */
export function realtimeUrl(gatewayUrl: string): string {
  const [scheme, rest] = gatewayUrl.replace(/\/+$/, "").split("://", 2);
  return `${scheme === "http" ? "ws" : "wss"}://${rest}${REALTIME_PATH}`;
}

/**
 * Return the bytes for a frame: bytes as-is, a path read from disk.
 */
export async function encodeFrame(frame: RealtimeFrame): Promise<Buffer> {
  if (typeof frame === "string") {
    const { readFile } = await import("fs/promises");
    return readFile(frame);
  }
  if (frame instanceof ArrayBuffer) {
    return Buffer.from(frame);
  }
  return Buffer.isBuffer(frame) ? frame : Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
}

function responseFormatOf(
  format: ZodType | Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (format === undefined || (format as Record<string, unknown>).type === "json_schema") {
    return format as Record<string, unknown> | undefined;
  }
  const schema = convertToJsonSchema(format, { target: "openApi3" }) as Record<string, unknown>;
  return { type: "json_schema", json_schema: { name: "frame", schema } };
}

async function loadWs(): Promise<WsModule> {
  try {
    const mod = (await import("ws")) as unknown as { default?: WsModule };
    return mod.default ?? (mod as unknown as WsModule);
  } catch {
    throw new DependencyError(
      "websockets are not installed",
      "missing_dependency",
      "Install it with `npm install ws` or `yarn add ws`"
    );
  }
}

/** A socket's events, in order, as a pull queue. */
class Inbox {
  private queue: Incoming[] = [];
  private waiters: Array<(item: Incoming) => void> = [];

  constructor(socket: Socket) {
    socket.on("message", (raw, isBinary) => {
      if (isBinary) return;
      try {
        this.push({ event: JSON.parse(String(raw)) });
      } catch {
        this.push({ event: { type: "error", message: "Invalid event from the gateway" } });
      }
    });
    socket.on("close", (code, reason) => this.push({ closed: { code, reason: String(reason) } }));
    socket.on("error", () => undefined);
  }

  next(): Promise<Incoming> {
    const item = this.queue.shift();
    return item ? Promise.resolve(item) : new Promise((resolve) => this.waiters.push(resolve));
  }

  private push(item: Incoming): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.queue.push(item);
  }
}

/** A socket that did not open or closed before its first event: the next fallback may serve. */
class TransportError extends Error {}

/** The model's reply for one frame (a `realtime.delta.v1alpha` event). */
export class Reply {
  readonly frameId: number | null;
  readonly content: Record<string, any>;
  readonly latencyMs: number | null;

  constructor(event: { frame_id?: number | null; content: Record<string, any>; latency_ms?: number | null }) {
    this.frameId = event.frame_id ?? null;
    this.content = event.content;
    this.latencyMs = event.latency_ms ?? null;
  }

  /** The reply text, or an empty string for a reply without text. */
  get text(): string {
    return typeof this.content.text === "string" ? this.content.text : "";
  }

  /** `content.data`, else the text parsed as JSON, else null. */
  get data(): any {
    if ("data" in this.content) return this.content.data;
    try {
      return JSON.parse(this.text);
    } catch {
      return null;
    }
  }
}

/** An open Realtime API session. Get one from {@link Realtime.connect}. */
export class RealtimeSession implements AsyncIterable<Reply> {
  readonly info: Event;
  readonly id: string;
  readonly maxFps: number;
  readonly fps: number;
  latest: Reply | null = null;
  dropped = 0;
  readonly errors: RealtimeError[] = [];
  error: RealtimeError | null = null;
  stats: RealtimeStats | null = null;
  private next = 0;
  private closing = false;
  private done = false;
  private replies: Array<Reply | null> = [];
  private waiters: Array<() => void> = [];
  private ended: Promise<void>;

  constructor(private readonly socket: Socket, inbox: Inbox, created: Event, fps?: number) {
    this.info = created;
    this.id = created.session_id;
    this.maxFps = created.max_fps;
    this.fps = Math.min(fps || this.maxFps, this.maxFps);
    this.ended = this.read(inbox);
  }

  /** True once the session has ended. */
  get closed(): boolean {
    return this.done;
  }

  /** Send a frame, waiting for the next slot at `fps`. */
  async send(frame: RealtimeFrame): Promise<void> {
    const wait = this.next - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    await this.push(frame);
  }

  /**
   * Send a frame only if a slot at `fps` is free now. Call it on every frame of a live source.
   *
   * @returns True if the frame was sent.
   */
  async offer(frame: RealtimeFrame): Promise<boolean> {
    if (this.done || Date.now() < this.next) return false;
    await this.push(frame);
    return true;
  }

  /**
   * End the session.
   *
   * @returns The `session.stats` event, if it arrived within `timeoutMs`.
   */
  async close(timeoutMs = CLOSE_TIMEOUT_MS): Promise<RealtimeStats | null> {
    this.closing = true;
    if (!this.done && this.socket.readyState === this.socket.OPEN) {
      this.socket.send(JSON.stringify({ type: "session.close" }));
      await Promise.race([this.ended, new Promise((resolve) => setTimeout(resolve, timeoutMs).unref())]);
    }
    if (!this.done) this.socket.terminate();
    await this.ended;
    return this.stats;
  }

  /**
   * Yield replies until the session ends.
   *
   * @throws {RealtimeError} If the session ended on an error without stats.
   */
  async *[Symbol.asyncIterator](): AsyncIterator<Reply> {
    for (;;) {
      while (this.replies.length === 0) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
      const reply = this.replies[0];
      if (reply === null) break;
      this.replies.shift();
      yield reply;
    }
    if (this.error && this.stats === null) throw this.error;
  }

  private put(item: Reply | null): void {
    if (this.replies.length >= MAX_REPLIES) this.replies.shift();
    this.replies.push(item);
    this.waiters.splice(0).forEach((wake) => wake());
  }

  private async push(frame: RealtimeFrame): Promise<void> {
    this.next = Date.now() + 1000 / this.fps;
    const bytes = await encodeFrame(frame);
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(bytes);
  }

  private async read(inbox: Inbox): Promise<void> {
    try {
      for (;;) {
        const item = await inbox.next();
        if ("closed" in item) {
          if (!this.closing && this.error === null) {
            this.error = new RealtimeError(
              `Connection closed before session.stats: ${item.closed.code} ${item.closed.reason}`.trim(),
              "connection_closed"
            );
          }
          return;
        }
        const event = item.event;
        switch (event.type) {
          case "realtime.delta.v1alpha":
            this.latest = new Reply(event as ConstructorParameters<typeof Reply>[0]);
            this.put(this.latest);
            break;
          case "frame.dropped":
            this.dropped += 1;
            break;
          case "error":
            if (event.frame !== null && event.frame !== undefined) {
              this.errors.push(RealtimeError.fromEvent(event));
            } else {
              this.error = RealtimeError.fromEvent(event);
            }
            break;
          case "session.stats":
            this.stats = event as RealtimeStats;
            return;
        }
      }
    } finally {
      this.done = true;
      this.put(null);
      if (this.socket.readyState === this.socket.OPEN) this.socket.close();
    }
  }
}

/** Realtime API resource: one session streams frames and gets a reply per frame. */
export class Realtime {
  /** The Realtime API socket. */
  readonly url: string;

  /**
   * @param client - VLM Run client configuration (provides the API key).
   * @param url - Realtime API socket, e.g. from {@link realtimeUrl}.
   */
  constructor(private readonly client: Pick<Client, "apiKey">, url: string) {
    this.url = url;
  }

  /**
   * Open a session. Waits in the session queue, follows an edge redirect, and falls back to the
   * gateway once. Call `session.close()` when done.
   *
   * @example
   * ```typescript
   * const session = await client.realtime.connect("roboflow/rfdetr-large", { fps: 5 });
   * try {
   *   await session.send(jpeg);
   *   for await (const reply of session) console.log(reply.content);
   * } finally {
   *   await session.close();
   * }
   * ```
   *
   * @throws {ConfigurationError} If the client has no API key.
   * @throws {DependencyError} If `ws` is not installed.
   * @throws {RealtimeError} If the gateway refuses the session.
   */
  async connect(model: string, options: RealtimeConnectOptions = {}): Promise<RealtimeSession> {
    if (!this.client.apiKey) {
      throw new ConfigurationError(
        "The Realtime API needs an API key",
        "configuration_error",
        "Set VLMRUN_API_KEY, or pass apiKey to VlmRun"
      );
    }
    const WebSocket = await loadWs();
    const fields: Record<string, unknown> = {
      type: "session.create",
      version: "v1alpha",
      model,
      method: options.method,
      prompt: options.prompt,
      response_format: responseFormatOf(options.responseFormat),
      ...options.extraBody,
    };
    const create = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    const query = new URLSearchParams();
    if (options.edge) query.set("edge", options.edge);
    if (options.region) query.set("region", options.region);
    const qs = query.toString();
    const gateway = qs ? `${this.url}${this.url.includes("?") ? "&" : "?"}${qs}` : this.url;
    const { socket, inbox, created } = await this.open(WebSocket, create, gateway, options.signal);
    return new RealtimeSession(socket, inbox, created, options.fps);
  }

  private async open(
    WebSocket: WsModule,
    create: Record<string, unknown>,
    gateway: string,
    signal?: AbortSignal
  ): Promise<{ socket: Socket; inbox: Inbox; created: Event }> {
    let url = gateway;
    let key = this.client.apiKey;
    let fallback: string | null = null;
    for (;;) {
      let opened: { socket: Socket; inbox: Inbox; event: Event };
      try {
        opened = await handshake(WebSocket, url, key, create, signal);
      } catch (error) {
        if (!(error instanceof TransportError)) throw error;
        if (fallback === null) throw new RealtimeError(error.message, "connection_error");
        [url, key, fallback] = [fallback, this.client.apiKey, null];
        continue;
      }
      const { socket, inbox, event } = opened;
      if (event.type === "session.created") return { socket, inbox, created: event };
      socket.close();
      const trusted: string | null = url === gateway ? event.fallback ?? null : null;
      if (event.type === "session.redirect") {
        [url, key] = [event.url, event.client_secret];
        fallback = trusted ?? fallback;
      } else if (fallback ?? trusted) {
        [url, key, fallback] = [(fallback ?? trusted) as string, this.client.apiKey, null];
      } else {
        throw RealtimeError.fromEvent(event);
      }
    }
  }
}

async function handshake(
  WebSocket: WsModule,
  url: string,
  key: string,
  create: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ socket: Socket; inbox: Inbox; event: Event }> {
  signal?.throwIfAborted?.();
  const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } });
  const inbox = new Inbox(socket);
  const abort = () => socket.terminate();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", (error) => reject(new TransportError(error.message)));
      socket.once("close", () => reject(new TransportError("closed before open")));
    });
    socket.send(JSON.stringify(create));
    for (;;) {
      const item = await inbox.next();
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      if ("closed" in item) {
        throw new TransportError(`closed before session.created: ${item.closed.code}`);
      }
      if (item.event.type !== "session.queued") return { socket, inbox, event: item.event };
    }
  } catch (error) {
    socket.terminate();
    if (signal?.aborted) throw signal.reason ?? error;
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
