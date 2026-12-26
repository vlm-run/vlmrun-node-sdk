import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import sharp from "sharp";
import { z } from "zod";
import { z as z3 } from "zod/v3";

import {
  APIError,
  ConfigurationError,
  InputError,
  Realtime,
  RealtimeError,
  RealtimeReply,
  VlmRun,
  encodeFrame,
  realtimeUrl,
} from "../../../src";
import { FakeGateway, STATS } from "./realtime-gateway";

const RAW = { data: new Uint8Array(8 * 8 * 3), width: 8, height: 8 };
const JPEG_MAGIC = "ffd8ff";

const gateways: FakeGateway[] = [];

async function startGateway(options?: ConstructorParameters<typeof FakeGateway>[0]) {
  const gateway = await new FakeGateway(options).start();
  gateways.push(gateway);
  return gateway;
}

function realtime(url: string, apiKey = "sk-test") {
  return new Realtime({ apiKey, baseURL: "https://api.example.com" }, url);
}

const magic = (image: Uint8Array) => Buffer.from(image).subarray(0, 3).toString("hex");

let jpeg: Buffer;

beforeAll(async () => {
  jpeg = await sharp(RAW.data, { raw: { width: 8, height: 8, channels: 3 } }).jpeg().toBuffer();
});

afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.stop()));
});

describe("opening a session", () => {
  it("waits in the queue, follows the redirect and sends session.create to both", async () => {
    const gateway = await startGateway();
    const positions: unknown[] = [];
    const session = await realtime(gateway.url()).connect("google/gemma4-e2b-it", {
      method: "chat",
      prompt: "hi",
      responseFormat: z.object({ caption: z.string(), tags: z.array(z.string()) }),
      extraBody: { max_tokens: 64 },
      onQueued: (position) => positions.push(position),
    });
    await session.close();

    expect([session.id, session.fps]).toEqual(["s1", 20]);
    expect(positions).toEqual([1]);
    expect(gateway.auth).toEqual([
      ["gateway", "Bearer sk-test"],
      ["edge", "Bearer ek_edge"],
    ]);
    expect(gateway.creates[1]).toEqual(gateway.creates[0]);
    expect(gateway.creates[0]).toEqual({
      type: "session.create",
      version: "v1alpha",
      model: "google/gemma4-e2b-it",
      method: "chat",
      prompt: "hi",
      max_tokens: 64,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "frame",
          schema: {
            type: "object",
            properties: {
              caption: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
            },
            required: ["caption", "tags"],
            additionalProperties: false,
          },
        },
      },
    });
  });

  it("leaves unset options to the API and caps fps at max_fps", async () => {
    const gateway = await startGateway({ redirect: false, maxFps: 10 });
    const { connect } = bind(realtime(gateway.url()));
    const [unset, high, low] = await Promise.all([
      connect("facebook/sam3.1"),
      connect("facebook/sam3.1", { fps: 50 }),
      connect("facebook/sam3.1", { fps: 2 }),
    ]);
    expect([unset.fps, high.fps, low.fps]).toEqual([10, 10, 2]);
    expect(gateway.creates[0]).toEqual({
      type: "session.create",
      version: "v1alpha",
      model: "facebook/sam3.1",
    });
    await Promise.all([unset, high, low].map((session) => session.close()));
  });

  it("takes a Zod 3 schema as responseFormat", async () => {
    const gateway = await startGateway({ redirect: false });
    const responseFormat = z3.object({ caption: z3.string() });
    const session = await realtime(gateway.url()).connect("m", { responseFormat });
    await session.close();
    expect(gateway.creates[0].response_format).toMatchObject({
      json_schema: { schema: { properties: { caption: { type: "string" } } } },
    });
  });

  it("passes a response_format object through unchanged", async () => {
    const gateway = await startGateway({ redirect: false });
    const responseFormat = { type: "json_object" };
    const session = await realtime(gateway.url()).connect("m", { responseFormat });
    await session.close();
    expect(gateway.creates[0].response_format).toEqual(responseFormat);
  });

  it("puts edge and region on the socket URL", async () => {
    const gateway = await startGateway({ redirect: false });
    const { connect } = bind(realtime(gateway.url()));
    await (await connect("m", { edge: "none" })).close();
    await (await connect("m", { region: "us-west" })).close();
    expect(gateway.paths).toEqual(["/v1/ws?edge=none", "/v1/ws?region=us-west"]);
  });

  it("falls back to the gateway with the API key when the edge fails", async () => {
    const gateway = await startGateway({ edgeFails: true });
    const session = await realtime(gateway.url()).connect("m");
    await session.close();
    expect(gateway.auth).toEqual([
      ["gateway", "Bearer sk-test"],
      ["edge", "Bearer ek_edge"],
      ["fallback", "Bearer sk-test"],
    ]);
  });

  it("never sends the API key to a fallback named by an edge", async () => {
    const evil = await startGateway({ redirect: false });
    const gateway = await startGateway({
      edgeRedirect: {
        url: "ws://127.0.0.1:9/v1/ws",
        client_secret: "x",
        fallback: evil.url(),
      },
    });
    const session = await realtime(gateway.url()).connect("m");
    await session.close();
    expect(evil.auth).toEqual([]);
    expect(gateway.auth[gateway.auth.length - 1]).toEqual(["fallback", "Bearer sk-test"]);
  });

  it("stops following an endless redirect chain", async () => {
    const edgeRedirect: Record<string, unknown> = { client_secret: "x" };
    const gateway = await startGateway({ edgeRedirect });
    edgeRedirect.url = gateway.url("edge");
    const session = await realtime(gateway.url()).connect("m");
    await session.close();
    expect(gateway.auth.filter(([where]) => where === "edge")).toHaveLength(5);
    expect(gateway.auth[gateway.auth.length - 1][0]).toBe("fallback");
  });

  it("raises the gateway's error", async () => {
    const gateway = await startGateway({ openError: "not_found_error" });
    const error = await realtime(gateway.url()).connect("nope/model").catch((e) => e);
    expect(error).toBeInstanceOf(RealtimeError);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toMatchObject({ message: "nope", error_type: "not_found_error" });
    expect(error.frame).toBeUndefined();
  });

  it("raises when the gateway cannot be reached", async () => {
    const error = await realtime("ws://127.0.0.1:9/v1/ws").connect("m").catch((e) => e);
    expect(error).toBeInstanceOf(RealtimeError);
    expect(error.error_type).toBe("connection_closed");
    expect(error.message).toContain("ECONNREFUSED");
  });

  it.each([
    [401, "authentication_error"],
    [503, "connection_closed"],
  ])("reports an HTTP %i from the gateway as %s", async (httpStatus, error_type) => {
    const gateway = await startGateway({ httpStatus });
    const opening = realtime(gateway.url()).connect("m");
    await expect(opening).rejects.toMatchObject({
      name: "RealtimeError",
      http_status: httpStatus,
      error_type,
    });
  });

  it("closes the socket when a queued open is aborted", async () => {
    const gateway = await startGateway({ queueForever: true });
    const controller = new AbortController();
    const opening = realtime(gateway.url()).connect("m", {
      signal: controller.signal,
      onQueued: () => controller.abort(new Error("gave up")),
    });
    await expect(opening).rejects.toThrow("gave up");
    await until(() => gateway.disconnects === 1);
  });

  it("needs an API key", async () => {
    const opening = realtime("ws://127.0.0.1:9/v1/ws", "").connect("m");
    await expect(opening).rejects.toBeInstanceOf(ConfigurationError);
  });
});

describe("streaming", () => {
  it("returns replies, drops, frame errors and stats", async () => {
    const dir = mkdtempSync(join(tmpdir(), "realtime-"));
    const path = join(dir, "photo.jpg");
    writeFileSync(path, jpeg);
    const gateway = await startGateway();
    const session = await realtime(gateway.url()).connect("m");

    for (const frame of [jpeg, RAW, sharp(jpeg), path]) {
      await session.send(frame);
    }
    rmSync(dir, { recursive: true });
    const replies: RealtimeReply[] = [];
    for await (const reply of session) {
      replies.push(reply);
      if (replies.length === 2) break;
    }
    expect(session.closed).toBe(false);
    const stats = await session.close();

    expect(gateway.images.map(magic)).toEqual(Array(4).fill(JPEG_MAGIC));
    expect(replies.map((r) => r.data.caption)).toEqual(["frame 1", "frame 4"]);
    expect(replies[0]).toMatchObject({ frameId: 0, latencyMs: 12.5 });
    expect(session.latest).toBe(replies[1]);
    expect(session.dropped).toBe(1);
    expect(session.errors.map((e) => e.frame)).toEqual([3]);
    expect(stats).toMatchObject(STATS);
    expect(session.closed).toBe(true);
    expect(await session.next()).toEqual({ value: undefined, done: true });
  });

  it("offer skips until the next slot, and send waits for it", async () => {
    const gateway = await startGateway({ redirect: false, maxFps: 10 });
    const session = await realtime(gateway.url()).connect("m");
    const started = performance.now();
    expect(await session.offer(jpeg)).toBe(true);
    expect(await session.offer(jpeg)).toBe(false);
    await session.send(jpeg);
    expect(performance.now() - started).toBeGreaterThanOrEqual(95);
    await session.close();
    expect(gateway.images).toHaveLength(2);
    expect(await session.offer(jpeg)).toBe(false);
    await expect(session.send(jpeg)).rejects.toBeInstanceOf(RealtimeError);
  });

  it("paces sends that are not awaited one by one", async () => {
    const gateway = await startGateway({ redirect: false, maxFps: 20 });
    const session = await realtime(gateway.url()).connect("m");
    const started = performance.now();
    await Promise.all([session.send(jpeg), session.send(jpeg), session.send(jpeg)]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(95);
    await session.close();
  });

  it("keeps the newest 256 replies when nobody reads them", async () => {
    const gateway = await startGateway({ redirect: false, maxFps: 1e6, allReply: true });
    const session = await realtime(gateway.url()).connect("m");
    for (let i = 0; i < 300; i += 1) {
      await session.send(jpeg);
    }
    await session.close();
    const ids: Array<number | null> = [];
    for await (const reply of session) ids.push(reply.frameId);
    expect([ids.length, ids[0], ids[255]]).toEqual([256, 44, 299]);
  });

  it("raises an abnormal close after the queued replies", async () => {
    const gateway = await startGateway({ redirect: false, abortAfter: 1 });
    const session = await realtime(gateway.url()).connect("m");
    await session.send(jpeg);
    await session.send(jpeg);
    const replies: RealtimeReply[] = [];
    const reading = (async () => {
      for await (const reply of session) replies.push(reply);
    })();
    await expect(reading).rejects.toMatchObject({ error_type: "connection_closed" });
    expect(replies).toHaveLength(1);
    expect(await session.close()).toBeNull();
  });

  it("raises a session-level error with its retry_after", async () => {
    const sessionError = { error_type: "rate_limit_error", message: "slow", retry_after: 3 };
    const gateway = await startGateway({ redirect: false, sessionError });
    const session = await realtime(gateway.url()).connect("m");
    await session.send(jpeg);
    await expect(session.next()).rejects.toMatchObject({
      error_type: "rate_limit_error",
      retry_after: 3,
    });
    await session.close();
  });

  it("close gives up on a gateway that never sends stats", async () => {
    const gateway = await startGateway({ redirect: false, ignoreClose: true });
    const session = await realtime(gateway.url()).connect("m");
    expect(await session.close(100)).toBeNull();
    expect(session.closed).toBe(true);
    expect(session.error).toBeNull();
  });
});

describe("frames and replies", () => {
  it("encodes raw pixels and sharp images as JPEG, and leaves bytes alone", async () => {
    const png = await sharp(jpeg).ensureAlpha().png().toBuffer();
    const rgba = { data: new Uint8Array(8 * 8 * 4), width: 8, height: 8, channels: 4 as const };
    for (const frame of [RAW, rgba, sharp(png)]) {
      expect(magic(await encodeFrame(frame))).toBe(JPEG_MAGIC);
    }
    expect(await encodeFrame(png)).toBe(png);
    await expect(encodeFrame({} as any)).rejects.toBeInstanceOf(InputError);
  });

  it("reads data from content.data, then from JSON text", () => {
    const data = (content: Record<string, unknown>) => new RealtimeReply({ content }).data;
    expect(data({ data: { a: 1 }, text: "x" })).toEqual({ a: 1 });
    expect(data({ text: '{"a": 2}' })).toEqual({ a: 2 });
    expect(data({ text: "plain" })).toBeNull();
    expect(new RealtimeReply({ content: { object: "img.pose.kpts" } }).text).toBe("");
  });
});

describe("resource", () => {
  it("is the same on the client and the gateway", () => {
    const saved = process.env.VLMRUN_GATEWAY_URL;
    delete process.env.VLMRUN_GATEWAY_URL;
    try {
      const client = new VlmRun({ apiKey: "k" });
      expect(client.realtime).toBe(client.gateway.realtime);
      expect(client.realtime.url).toBe("wss://gateway.vlm.run/v1/ws");
    } finally {
      if (saved !== undefined) process.env.VLMRUN_GATEWAY_URL = saved;
    }
  });

  it("derives the socket URL from the gateway URL", () => {
    expect(realtimeUrl("http://localhost:8000/v1/")).toBe("ws://localhost:8000/v1/ws");
  });
});

function bind(resource: Realtime) {
  return { connect: resource.connect.bind(resource) };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(done()).toBe(true);
}
