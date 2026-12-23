import { spawn } from "child_process";
import { VlmRun, type RawFrame, type RealtimeSession } from "../src";

const client = new VlmRun({
  apiKey: process.env.VLMRUN_API_KEY ?? "your-api-key",
});

const FPS = 5;

/** Decode a video file, webcam or stream URL to raw RGB frames. Needs `ffmpeg`. */
async function* videoFrames(source: string, width = 640, height = 360): AsyncGenerator<RawFrame> {
  const ffmpeg = spawn(
    "ffmpeg",
    ["-loglevel", "error", "-i", source, "-vf", `fps=${FPS},scale=${width}:${height}`]
      .concat(["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]),
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const size = width * height * 3;
  let buffer = Buffer.alloc(0);
  try {
    for await (const chunk of ffmpeg.stdout) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= size) {
        yield { data: buffer.subarray(0, size), width, height };
        buffer = buffer.subarray(size);
      }
    }
  } finally {
    ffmpeg.kill();
  }
}

async function sendFrames(session: RealtimeSession, source: string) {
  for await (const frame of videoFrames(source)) {
    await session.send(frame);
  }
  await session.close();
}

async function showReplies(session: RealtimeSession) {
  for await (const reply of session) {
    console.log(reply.frameId, reply.latencyMs, reply.content);
  }
}

async function streamVideo(source: string) {
  const session = await client.realtime.connect("roboflow/rfdetr-large", { fps: FPS });
  try {
    await Promise.all([sendFrames(session, source), showReplies(session)]);
  } finally {
    console.log("stats", await session.close());
  }
}

streamVideo(process.argv[2] ?? "clip.mp4").catch((error) => {
  console.error("Realtime session failed:", error);
  process.exitCode = 1;
});

export { streamVideo, videoFrames };
