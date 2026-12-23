import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { z } from "zod";
import {
  ConfigurationError,
  Realtime,
  RealtimeError,
  Reply,
  VlmRun,
  realtimeUrl,
} from "../../../../src";
import { FakeGateway, FakeGatewayOptions } from "./fake-gateway";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const CAPTION = z.object({ caption: z.string(), tags: z.array(z.string()) });

const realtime = (url: string, apiKey = "sk-test") => new Realtime({ apiKey }, url);

async function withGateway<T>(
  options: FakeGatewayOptions,
  fn: (gateway: FakeGateway) => Promise<T>
): Promise<T> {
  const gateway = await new FakeGateway(options).start();
  try {
    return await fn(gateway);
  } finally {
    await gateway.stop();
  }
}

async function take(session: AsyncIterable<Reply>, n: number): Promise<Reply[]> {
  const replies: Reply[] = [];
  for await (const reply of session) {
    replies.push(reply);
    if (replies.length === n) break;
  }
  return replies;
}

describe("Realtime", () => {
  it("queues, follows the redirect, and returns replies and stats", async () => {
    const photo = join(mkdtempSync(join(tmpdir(), "rt-")), "photo.jpg");
    writeFileSync(photo, JPEG);
    await withGateway({}, async (gateway) => {
      const session = await realtime(gateway.url()).connect("google/gemma4-e2b-it", {
        method: "chat",
        prompt: "hi",
        responseFormat: CAPTION,
      });
      expect([session.id, session.fps]).toEqual(["s1", 20]);
      for (const frame of [JPEG, new Uint8Array(JPEG), JPEG, photo]) {
        await session.send(frame);
      }
      const replies = await take(session, 2);
      await session.close();

      expect(replies.map((r) => r.data.caption)).toEqual(["frame 1", "frame 4"]);
      expect(replies[0].data.tags).toEqual(["cup", "desk"]);
      expect(replies[0].latencyMs).toBe(12.5);
      expect(session.dropped).toBe(1);
      expect(session.errors.map((e) => e.frame)).toEqual([3]);
      expect(session.stats?.reads).toBe(2);
      expect(session.closed).toBe(true);
      expect(gateway.auth).toEqual([
        ["gateway", "Bearer sk-test"],
        ["edge", "Bearer ek_edge"],
      ]);
      expect(gateway.creates[0]).toEqual(gateway.creates[1]);
      const { response_format, ...create } = gateway.creates[0] as Record<string, any>;
      expect(create).toEqual({
        type: "session.create",
        version: "v1alpha",
        model: "google/gemma4-e2b-it",
        method: "chat",
        prompt: "hi",
      });
      expect(response_format.type).toBe("json_schema");
      expect(response_format.json_schema.name).toBe("frame");
      expect(response_format.json_schema.schema.required).toEqual(["caption", "tags"]);
    });
  });

  it("leaves unset values to the API and caps fps at max_fps", async () => {
    await withGateway({ redirect: false, maxFps: 10 }, async (gateway) => {
      const rt = realtime(gateway.url());
      let session = await rt.connect("facebook/sam3.1");
      expect(session.fps).toBe(10);
      await session.close();
      session = await rt.connect("facebook/sam3.1", { fps: 50 });
      expect(session.fps).toBe(10);
      await session.close();
      expect(gateway.creates[0]).toEqual({
        type: "session.create",
        version: "v1alpha",
        model: "facebook/sam3.1",
      });
    });
  });

  it("sends extraBody fields verbatim on session.create", async () => {
    await withGateway({ redirect: false }, async (gateway) => {
      const session = await realtime(gateway.url()).connect("m", {
        extraBody: { max_tokens: 32, method_params: { prompt: "car" } },
      });
      await session.close();
      expect(gateway.creates[0]).toMatchObject({
        max_tokens: 32,
        method_params: { prompt: "car" },
      });
    });
  });

  it("skips offered frames until the next slot, and send waits for it", async () => {
    await withGateway({ redirect: false, maxFps: 10 }, async (gateway) => {
      const session = await realtime(gateway.url()).connect("m");
      expect(await session.offer(JPEG)).toBe(true);
      expect(await session.offer(JPEG)).toBe(false);
      const started = Date.now();
      await session.send(JPEG);
      expect(Date.now() - started).toBeGreaterThanOrEqual(80);
      await session.close();
      expect(gateway.frames).toBe(2);
    });
  });

  it("falls back to the gateway with the API key when the edge fails", async () => {
    await withGateway({ edgeFails: true }, async (gateway) => {
      const session = await realtime(gateway.url()).connect("m");
      expect(session.id).toBe("s1");
      await session.close();
      expect(gateway.auth).toEqual([
        ["gateway", "Bearer sk-test"],
        ["edge", "Bearer ek_edge"],
        ["fallback", "Bearer sk-test"],
      ]);
    });
  });

  it("rejects with the gateway's error when it refuses the session", async () => {
    await withGateway({ openError: "not_found_error" }, async (gateway) => {
      const opening = realtime(gateway.url()).connect("nope/model");
      await expect(opening).rejects.toBeInstanceOf(RealtimeError);
      const error = (await opening.catch((e) => e)) as RealtimeError;
      expect([error.message, error.error_type, error.frame]).toEqual([
        "nope",
        "not_found_error",
        null,
      ]);
    });
  });

  it("does not let an edge route the API key to its own fallback", async () => {
    await withGateway({ redirect: false }, async (evil) => {
      const edgeRedirect = {
        url: "ws://127.0.0.1:9/v1/ws",
        client_secret: "x",
        fallback: evil.url(),
      };
      await withGateway({ edgeRedirect }, async (gateway) => {
        const session = await realtime(gateway.url()).connect("m");
        expect(session.id).toBe("s1");
        await session.close();
        expect(evil.auth).toEqual([]);
        expect(gateway.auth[gateway.auth.length - 1]).toEqual(["fallback", "Bearer sk-test"]);
      });
    });
  });

  it("throws from the replies when the connection closes abnormally", async () => {
    await withGateway({ redirect: false, abortAfter: 1 }, async (gateway) => {
      const session = await realtime(gateway.url()).connect("m");
      await session.send(JPEG);
      await session.send(JPEG);
      const error = await take(session, 10).catch((e) => e);
      await session.close();
      expect(error).toBeInstanceOf(RealtimeError);
      expect(error.error_type).toBe("connection_closed");
    });
  });

  it("closes the socket when a queued open is aborted", async () => {
    await withGateway({ queueForever: true }, async (gateway) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      await expect(
        realtime(gateway.url()).connect("m", { signal: controller.signal })
      ).rejects.toThrow();
      for (let i = 0; i < 20 && gateway.disconnects === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(gateway.disconnects).toBe(1);
    });
  });

  it("puts edge and region on the gateway socket", async () => {
    await withGateway({ redirect: false }, async (gateway) => {
      const rt = realtime(gateway.url());
      await (await rt.connect("m", { edge: "none" })).close();
      await (await rt.connect("m", { region: "us-west" })).close();
      expect(gateway.paths).toEqual(["/v1/ws?edge=none", "/v1/ws?region=us-west"]);
    });
  });

  it("rejects with a RealtimeError when the gateway is unreachable", async () => {
    const error = await realtime("ws://127.0.0.1:9/v1/ws").connect("m").catch((e) => e);
    expect(error).toBeInstanceOf(RealtimeError);
    expect(error.error_type).toBe("connection_error");
  });

  it("needs an API key", async () => {
    await expect(realtime("ws://127.0.0.1:9/v1/ws", "").connect("m")).rejects.toBeInstanceOf(
      ConfigurationError
    );
  });

  it("is served on the gateway's /ws path, at client.realtime", () => {
    const saved = process.env.VLMRUN_GATEWAY_URL;
    delete process.env.VLMRUN_GATEWAY_URL;
    try {
      const client = new VlmRun({ apiKey: "k" });
      expect(client.realtime).toBe(client.gateway.realtime);
      expect(client.realtime.url).toBe("wss://gateway.vlm.run/v1/ws");
      expect(realtimeUrl("http://localhost:8000/v1/")).toBe("ws://localhost:8000/v1/ws");
    } finally {
      if (saved !== undefined) process.env.VLMRUN_GATEWAY_URL = saved;
    }
  });

  it("reads reply data from content.data, then the text as JSON", () => {
    expect(new Reply({ frame_id: 0, content: { data: { a: 1 }, text: "x" } }).data).toEqual({ a: 1 });
    expect(new Reply({ frame_id: 0, content: { text: '{"a": 2}' } }).data).toEqual({ a: 2 });
    expect(new Reply({ frame_id: 0, content: { text: "plain" } }).data).toBeNull();
    expect(new Reply({ frame_id: 0, content: { object: "img.pose.kpts" } }).text).toBe("");
  });
});
