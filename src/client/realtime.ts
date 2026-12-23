/**
 * VLM Run Realtime API: stream frames over `WS /v1/ws` on the gateway.
 */

import { promises as fs } from "fs";
import type { ZodType } from "zod";

import { convertToJsonSchema } from "../utils/utils";
import type { Client } from "./base_requestor";
import {
  ConfigurationError,
  DependencyError,
  InputError,
  RealtimeError,
} from "./exceptions";
import { loadWs } from "./systemone/websocket";

const REALTIME_PATH = "/ws";
const JPEG_QUALITY = 80;
const MAX_QUEUED_REPLIES = 256;
const MAX_REDIRECTS = 5;
const OPEN_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;
const KEEPALIVE_MS = 20_000;

/** An edge cluster to serve the session, or `"none"` to stay on the gateway. */
export type RealtimeEdge = "none" | "us-west" | "us-east";

/** A region to serve the session in. */
export type RealtimeRegion = "us-west" | "us-central" | "us-east";

/** A server event, as sent on the socket. */
export type RealtimeEvent = { type: string } & Record<string, any>;

/** Uncompressed 8-bit pixels, e.g. from ffmpeg (`-pix_fmt rgb24`) or `sharp().raw()`. */
export interface RawFrame {
  data: Uint8Array;
  width: number;
  height: number;
  /** 3 for RGB (the default), 4 for RGBA, 1 for greyscale. */
  channels?: 1 | 2 | 3 | 4;
}

/** A `sharp` instance, or anything with the same `jpeg().toBuffer()` methods. */
export interface JpegEncodable {
  jpeg(options?: { quality?: number }): { toBuffer(): Promise<Uint8Array> };
}

/** Encoded image bytes, an image file path, raw pixels, or a `sharp` instance. */
export type RealtimeFrame = Uint8Array | string | RawFrame | JpegEncodable;

export interface RealtimeConnectOptions {
  /** Model method. Defaults to the model's default method. */
  method?: string;
  /** Text sent with every frame. */
  prompt?: string;
  /** A Zod schema for the reply, or an OpenAI-style `response_format` object. */
  responseFormat?: ZodType | Record<string, any>;
  /** Frames per second to send. Defaults to, and is capped at, the session's `max_fps`. */
  fps?: number;
  /** Defaults to the nearest edge with room. */
  edge?: RealtimeEdge;
  /** Defaults to the nearest region. */
  region?: RealtimeRegion;
  /** Other `session.create` fields, e.g. `{ max_tokens: 64, method_params: {...} }`. */
  extraBody?: Record<string, unknown>;
  /** Called with the queue position while the session waits for capacity. */
  onQueued?: (position: number | undefined) => void;
  /** Cancels opening the session. It has no effect once the session is open. */
  signal?: AbortSignal;
}

/**
 * Return the Realtime API socket for a gateway URL,
 * e.g. `wss://gateway.vlm.run/v1/ws`.
 */
export function realtimeUrl(gatewayUrl: string): string {
  return `${gatewayUrl.replace(/\/+$/, "").replace(/^http/, "ws")}${REALTIME_PATH}`;
}

/**
 * Return the image bytes to send for a frame. Encoded bytes and files are sent
 * as they are; raw pixels and `sharp` instances are encoded as JPEG.
 *
 * @throws {DependencyError} If raw pixels are given and `sharp` is not installed.
 */
export async function encodeFrame(frame: RealtimeFrame): Promise<Uint8Array> {
  if (typeof frame === "string") {
    return fs.readFile(frame);
  }
  if (frame instanceof Uint8Array) {
    return frame;
  }
  if ("jpeg" in frame && typeof frame.jpeg === "function") {
    return frame.jpeg({ quality: JPEG_QUALITY }).toBuffer();
  }
  if (!("data" in frame) || !frame.width || !frame.height) {
    throw new InputError(
      "Unsupported realtime frame",
      "input_error",
      "Pass encoded image bytes, a file path, a sharp instance, or { data, width, height }",
    );
  }
  const { data, width, height, channels = 3 } = frame;
  const sharp = await loadSharp();
  return sharp(data, { raw: { width, height, channels } })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
}

async function loadSharp(): Promise<typeof import("sharp")["default"]> {
  try {
    const mod = (await import("sharp")) as any;
    return mod.default ?? mod;
  } catch {
    throw new DependencyError(
      "sharp is not installed",
      "missing_dependency",
      "Install it with `npm install sharp` or `yarn add sharp`, or send encoded image bytes",
    );
  }
}

function toResponseFormat(
  format: ZodType | Record<string, any> | undefined,
): Record<string, any> | undefined {
  if (typeof (format as any)?.safeParse !== "function") {
    return format as Record<string, any> | undefined;
  }
  const { $schema, ...schema } = convertToJsonSchema(format) as Record<string, any>;
  return { type: "json_schema", json_schema: { name: "frame", schema } };
}

/** The model's reply for one frame (a `realtime.delta.v1alpha` event). */
export class RealtimeReply {
  readonly frameId: number | null;
  readonly content: Record<string, any>;
  readonly latencyMs: number | null;

  constructor(event: Record<string, any>) {
    this.frameId = event.frame_id ?? null;
    this.content = event.content ?? {};
    this.latencyMs = event.latency_ms ?? null;
  }

  /** The reply text, or an empty string for a reply without text. */
  get text(): string {
    return this.content.text ?? "";
  }

  /** `content.data`, else the text parsed as JSON, else null. */
  get data(): any {
    if ("data" in this.content) {
      return this.content.data;
    }
    try {
      return JSON.parse(this.text);
    } catch {
      return null;
    }
  }
}

/**
 * A websocket read as a queue of JSON events. It listens from construction, so
 * no event is lost between the handshake and the session taking over.
 */
class EventSocket {
  private readonly ws: import("ws");
  private readonly events: RealtimeEvent[] = [];
  private readonly closed: Promise<void>;
  private wake: (() => void) | null = null;
  private isClosed = false;
  private alive = true;
  private failure: Error | null = null;
  private closeCode = 1006;
  private closeReason = "";
  private httpStatus: number | undefined;

  constructor(WebSocket: typeof import("ws"), url: string, key: string) {
    this.ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${key}` },
      handshakeTimeout: OPEN_TIMEOUT_MS,
      // Frames are already compressed images.
      perMessageDeflate: false,
    });
    const keepalive = setInterval(() => this.ping(), KEEPALIVE_MS);
    keepalive.unref();

    this.ws.on("pong", () => {
      this.alive = true;
    });
    this.ws.on("message", (raw) => {
      this.alive = true;
      try {
        this.events.push(JSON.parse(String(raw)));
      } catch {
        this.failure = new Error("the gateway sent an event that is not JSON");
        this.ws.terminate();
      }
      this.notify();
    });
    this.ws.on("unexpected-response", (_request, response) => {
      this.httpStatus = response.statusCode;
      this.failure = new Error(`HTTP ${response.statusCode} ${response.statusMessage ?? ""}`.trim());
      this.ws.terminate();
    });
    this.ws.on("error", (error) => {
      this.failure = this.failure ?? error;
    });
    this.closed = new Promise((resolve) => {
      this.ws.on("close", (code, reason) => {
        clearInterval(keepalive);
        this.isClosed = true;
        this.closeCode = code;
        this.closeReason = String(reason);
        this.notify();
        resolve();
      });
    });
  }

  /** True if the peer closed the socket normally. */
  get closedCleanly(): boolean {
    return this.failure === null && [1000, 1001].includes(this.closeCode);
  }

  /** Why the socket closed. */
  closeError(message: string): RealtimeError {
    const detail =
      this.failure?.message ||
      `code ${this.closeCode}${this.closeReason ? `, ${this.closeReason}` : ""}`;
    const refused = this.httpStatus === 401 || this.httpStatus === 403;
    const error = new RealtimeError(
      `${message}: ${detail}`,
      refused ? "authentication_error" : "connection_closed",
    );
    error.http_status = this.httpStatus;
    return error;
  }

  /** Wait until the socket is open. */
  async opened(): Promise<void> {
    if (this.ws.readyState === this.ws.CONNECTING) {
      await new Promise<void>((resolve) => {
        this.ws.once("open", resolve);
        this.ws.once("close", () => resolve());
      });
    }
    if (this.ws.readyState !== this.ws.OPEN) {
      throw this.closeError("Could not connect to the Realtime API");
    }
  }

  /** The next event, or null once the socket has closed. One reader at a time. */
  async next(): Promise<RealtimeEvent | null> {
    while (this.events.length === 0 && !this.isClosed) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.events.shift() ?? null;
  }

  /** Send a message, resolving once it is written out. */
  send(message: Uint8Array | string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.send(message, (error) => {
        if (error) {
          this.failure = this.failure ?? error;
          reject(this.closeError("The realtime connection is closed"));
        } else {
          resolve();
        }
      });
    });
  }

  /** Close the socket, dropping it if the peer does not answer in time. */
  async close(timeoutMs: number): Promise<void> {
    this.ws.close();
    const timer = setTimeout(() => this.ws.terminate(), timeoutMs);
    await this.closed;
    clearTimeout(timer);
  }

  /** Drop the connection without a closing handshake. */
  terminate(): void {
    this.ws.terminate();
  }

  private notify(): void {
    this.wake?.();
    this.wake = null;
  }

  private ping(): void {
    if (this.ws.readyState !== this.ws.OPEN) {
      return;
    }
    if (!this.alive) {
      this.failure = this.failure ?? new Error("keepalive ping timed out");
      this.ws.terminate();
      return;
    }
    this.alive = false;
    this.ws.ping();
  }
}

/**
 * An open Realtime API session. Get one from {@link Realtime.connect}, and
 * {@link close} it when done.
 *
 * Iterate it for the replies. Leaving a `for await` loop early does not end the
 * session: a later loop or {@link next} call continues with the next reply.
 */
export class RealtimeSession implements AsyncIterableIterator<RealtimeReply> {
  /** The `session.created` event. */
  readonly info: RealtimeEvent;
  readonly id: string;
  /** The most frames per second the session accepts. */
  readonly maxFps: number;
  /** Frames per second this session sends. */
  readonly fps: number;
  /** The last reply. */
  latest: RealtimeReply | null = null;
  /** How many frames the server dropped. */
  dropped = 0;
  /** Errors for single frames; the session stays open. */
  errors: RealtimeError[] = [];
  /** The error that ended the session. */
  error: RealtimeError | null = null;
  /** The `session.stats` event, once the session has ended. */
  stats: RealtimeEvent | null = null;
  /** True once the session has ended. */
  closed = false;

  private readonly socket: EventSocket;
  private readonly reader: Promise<void>;
  private replies: RealtimeReply[] = [];
  private waiters: Array<() => void> = [];
  private nextSlot = 0;
  private closing: Promise<RealtimeEvent | null> | null = null;

  /** @internal */
  constructor(socket: EventSocket, created: RealtimeEvent, fps?: number) {
    this.socket = socket;
    this.info = created;
    this.id = created.session_id;
    this.maxFps = created.max_fps;
    this.fps = Math.min(fps || this.maxFps, this.maxFps);
    this.reader = this.read();
  }

  /**
   * Send a frame, waiting for the next slot at {@link fps}.
   *
   * @throws {RealtimeError} If the session has ended.
   */
  async send(frame: RealtimeFrame): Promise<void> {
    const wait = this.nextSlot - performance.now();
    this.takeSlot();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    await this.push(frame);
  }

  /**
   * Send a frame only if a slot at {@link fps} is free now. Call it on every
   * frame of a live source; frames between slots are skipped.
   *
   * @returns True if the frame was sent.
   */
  async offer(frame: RealtimeFrame): Promise<boolean> {
    if (this.closed || performance.now() < this.nextSlot) {
      return false;
    }
    this.takeSlot();
    try {
      await this.push(frame);
      return true;
    } catch (error) {
      // The session ended while the frame was being encoded or sent.
      if (error instanceof RealtimeError) {
        return false;
      }
      throw error;
    }
  }

  /**
   * The next reply, or `done` once the session has ended.
   *
   * @throws {RealtimeError} If the session ended on an error without stats.
   */
  async next(): Promise<IteratorResult<RealtimeReply, undefined>> {
    while (this.replies.length === 0 && !this.closed) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const reply = this.replies.shift();
    if (reply) {
      return { value: reply, done: false };
    }
    if (this.error && !this.stats) {
      throw this.error;
    }
    return { value: undefined, done: true };
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  /**
   * End the session. Replies already received can still be read afterwards.
   *
   * @param timeoutMs - How long to wait for `session.stats`.
   * @returns The `session.stats` event, or null if it did not arrive.
   */
  close(timeoutMs: number = CLOSE_TIMEOUT_MS): Promise<RealtimeEvent | null> {
    this.closing = this.closing ?? this.shutdown(timeoutMs);
    return this.closing;
  }

  private async shutdown(timeoutMs: number): Promise<RealtimeEvent | null> {
    if (!this.closed) {
      const timer = setTimeout(() => this.socket.terminate(), timeoutMs);
      // A failed send means the connection is already gone, which ends the reader.
      this.socket.send(JSON.stringify({ type: "session.close" })).catch(() => {});
      await this.reader;
      clearTimeout(timer);
    }
    await this.socket.close(timeoutMs);
    return this.stats;
  }

  private takeSlot(): void {
    this.nextSlot = Math.max(this.nextSlot, performance.now()) + 1000 / this.fps;
  }

  private async push(frame: RealtimeFrame): Promise<void> {
    const image = await encodeFrame(frame);
    if (this.closed || this.closing) {
      throw (
        this.error ?? new RealtimeError("The realtime session has ended", "connection_closed")
      );
    }
    await this.socket.send(image);
  }

  private async read(): Promise<void> {
    let event: RealtimeEvent | null;
    while (!this.stats && (event = await this.socket.next())) {
      if (event.type === "realtime.delta.v1alpha") {
        this.latest = new RealtimeReply(event);
        // Keep the newest replies when the caller reads only `latest`.
        if (this.replies.length >= MAX_QUEUED_REPLIES) {
          this.replies.shift();
        }
        this.replies.push(this.latest);
      } else if (event.type === "frame.dropped") {
        this.dropped += 1;
      } else if (event.type === "error" && event.frame != null) {
        this.errors.push(RealtimeError.fromEvent(event));
      } else if (event.type === "error") {
        this.error = RealtimeError.fromEvent(event);
      } else if (event.type === "session.stats") {
        this.stats = event;
      }
      this.notify();
    }
    if (!this.stats && !this.error && !this.closing && !this.socket.closedCleanly) {
      this.error = this.socket.closeError("Connection closed before session.stats");
    }
    this.closed = true;
    this.notify();
  }

  private notify(): void {
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
  }
}

/** Realtime API resource: one session streams frames and gets a reply per frame. */
export class Realtime {
  private client: Client;
  /** Realtime API socket. */
  readonly url: string;

  /**
   * @param client - VLM Run API client configuration (provides the API key).
   * @param url - Realtime API socket, e.g. from {@link realtimeUrl}.
   */
  constructor(client: Client, url: string) {
    this.client = client;
    this.url = url;
  }

  /**
   * Open a session.
   *
   * Waits in the session queue, follows an edge redirect, and falls back to the
   * gateway once. Unset options take the API's defaults.
   *
   * @example
   * ```typescript
   * const session = await client.realtime.connect("roboflow/rfdetr-large");
   * try {
   *   await session.send("frame.jpg");
   *   const { value: reply } = await session.next();
   *   console.log(reply?.content);
   * } finally {
   *   console.log(await session.close());
   * }
   * ```
   *
   * @param model - Model id, e.g. `roboflow/rfdetr-large`.
   * @throws {ConfigurationError} If the client has no API key.
   * @throws {DependencyError} If the `ws` package is not installed.
   * @throws {RealtimeError} If the gateway cannot be reached or refuses the session.
   */
  async connect(
    model: string,
    options: RealtimeConnectOptions = {},
  ): Promise<RealtimeSession> {
    if (!this.client.apiKey) {
      throw new ConfigurationError(
        "The Realtime API needs an API key",
        "configuration_error",
        "Pass apiKey to VlmRun",
      );
    }
    const WebSocket = await loadWs();
    // JSON.stringify leaves out the undefined fields.
    const create = JSON.stringify({
      type: "session.create",
      version: "v1alpha",
      model,
      method: options.method,
      prompt: options.prompt,
      response_format: toResponseFormat(options.responseFormat),
      ...options.extraBody,
    });
    const url = new URL(this.url);
    if (options.edge) {
      url.searchParams.set("edge", options.edge);
    }
    if (options.region) {
      url.searchParams.set("region", options.region);
    }
    const { socket, event } = await this.open(WebSocket, url.toString(), create, options);
    return new RealtimeSession(socket, event, options.fps);
  }

  private async open(
    WebSocket: typeof import("ws"),
    gateway: string,
    create: string,
    options: RealtimeConnectOptions,
  ): Promise<{ socket: EventSocket; event: RealtimeEvent }> {
    let url = gateway;
    let key = this.client.apiKey;
    let fallback: string | undefined;
    let fellBack = false;
    let redirects = 0;

    const fallBack = (target: string) => {
      url = target;
      key = this.client.apiKey;
      fallback = undefined;
      fellBack = true;
    };

    for (;;) {
      let socket: EventSocket;
      let event: RealtimeEvent;
      try {
        ({ socket, event } = await this.handshake(WebSocket, url, key, create, options));
      } catch (error) {
        if (fallback === undefined || options.signal?.aborted) {
          throw error;
        }
        fallBack(fallback);
        continue;
      }
      if (event.type === "session.created") {
        return { socket, event };
      }
      socket.terminate();

      // The fallback gets the API key, so only the gateway may name it, not an edge.
      const trusted: string | undefined =
        url === gateway && !fellBack ? event.fallback : undefined;
      const target = fallback ?? trusted;
      if (event.type === "session.redirect" && redirects < MAX_REDIRECTS) {
        redirects += 1;
        url = event.url;
        key = event.client_secret;
        fallback = trusted ?? fallback;
      } else if (target) {
        fallBack(target);
      } else if (event.type === "session.redirect") {
        throw new RealtimeError("Too many realtime redirects", "too_many_redirects", event);
      } else {
        throw RealtimeError.fromEvent(event);
      }
    }
  }

  private async handshake(
    WebSocket: typeof import("ws"),
    url: string,
    key: string,
    create: string,
    { signal, onQueued }: RealtimeConnectOptions,
  ): Promise<{ socket: EventSocket; event: RealtimeEvent }> {
    signal?.throwIfAborted();
    const socket = new EventSocket(WebSocket, url, key);
    const abort = () => socket.terminate();
    signal?.addEventListener("abort", abort);
    try {
      await socket.opened();
      await socket.send(create);
      let event = await socket.next();
      while (event?.type === "session.queued") {
        onQueued?.(event.position);
        event = await socket.next();
      }
      if (!event) {
        throw socket.closeError("Connection closed before the session opened");
      }
      return { socket, event };
    } catch (error) {
      socket.terminate();
      throw signal?.aborted ? signal.reason : error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}
