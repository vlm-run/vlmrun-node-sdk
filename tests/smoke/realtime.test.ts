import { readFileSync } from "fs";
import { join } from "path";
import { z } from "zod";
import { Realtime, RealtimeConnectOptions, realtimeUrl } from "../../src";
import { API_KEY, CATALOG_FILE, GATEWAY_URL } from "./config";

const TIMEOUT_MS = 90_000;
const SCENE = readFileSync(join(__dirname, "assets", "scene.jpg"));
const CAPTION: RealtimeConnectOptions = {
  prompt: "Return JSON with a short 'caption' and 'tags' for this image.",
  responseFormat: z.object({ caption: z.string(), tags: z.array(z.string()) }),
};

type Case = [string, string | undefined, RealtimeConnectOptions];

function sessions(): Case[] {
  const { models = [] } = JSON.parse(readFileSync(CATALOG_FILE, "utf8")) as {
    models?: Array<Record<string, any>>;
  };
  return models.flatMap((m) => {
    const caps = m.capabilities ?? {};
    const options =
      m.task === "chat" && !m.default_method && caps.supports_json_schema
        ? CAPTION
        : m.task !== "embed" && (caps.supported_input_types ?? []).includes("text")
          ? { prompt: "circle" }
          : {};
    const methods: Array<string | undefined> = [m.default_method || undefined, ...(m.realtime.streams ?? [])];
    return methods.map((method): Case => [m.id, method, options]);
  });
}

const cases = sessions();
const realtime = new Realtime({ apiKey: API_KEY }, realtimeUrl(GATEWAY_URL));

describe("Realtime API smoke", () => {
  it("lists realtime models in the gateway catalog", () => {
    const catalog = JSON.parse(readFileSync(CATALOG_FILE, "utf8"));
    expect(catalog.error).toBeUndefined();
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases.map(([model, method, options]) => [`${model}:${method ?? "default"}`, model, method, options]))(
    "%s returns a reply and stats",
    async (_name, model, method, options) => {
      const session = await realtime.connect(model as string, {
        ...(options as RealtimeConnectOptions),
        method: method as string | undefined,
      });
      let reply;
      try {
        await session.send(SCENE);
        for await (reply of session) break;
      } finally {
        await session.close();
      }
      expect(reply?.frameId).toBe(0);
      expect(reply?.content.object).toBeTruthy();
      expect(session.stats?.reads).toBeGreaterThanOrEqual(1);
      expect(session.stats?.cost).toBeGreaterThan(0);
      if (options === CAPTION) {
        expect(typeof reply?.data.caption).toBe("string");
      }
    },
    TIMEOUT_MS
  );
});
