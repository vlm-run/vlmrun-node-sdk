import { config } from "dotenv";
config({ path: ".env.test" });

import sharp from "sharp";
import { VlmRun } from "../../../src/index";

jest.setTimeout(60000);

const IMAGE = "tests/integration/assets/invoice.jpg";

describe("Integration: Realtime", () => {
  // The gateway accepts the anonymous key "vlmrun", one session at a time.
  const client = new VlmRun({ apiKey: process.env.VLMRUN_API_KEY || "vlmrun" });

  it("should reply to an image file and to raw pixels", async () => {
    const { data, info } = await sharp(IMAGE)
      .resize(320)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const session = await client.realtime.connect("paddleocr/pp-ocrv6");
    try {
      for (const frame of [IMAGE, { data, width: info.width, height: info.height }]) {
        await session.send(frame);
        const { value: reply } = await session.next();
        expect(reply?.content.object).toBe("img.ocr.lines");
      }
    } finally {
      const stats = await session.close();
      expect(stats?.reads).toBe(2);
    }
  });

  it("should raise for an unknown model", async () => {
    await expect(client.realtime.connect("nope/model")).rejects.toMatchObject({
      name: "RealtimeError",
      event: { type: "error" },
    });
  });
});
