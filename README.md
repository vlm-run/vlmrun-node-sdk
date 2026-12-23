<div align="center">
<p align="center" style="width: 100%;">
    <img src="https://raw.githubusercontent.com/vlm-run/.github/refs/heads/main/profile/assets/vlm-black.svg" alt="VLM Run Logo" width="80" style="margin-bottom: -5px; color: #2e3138; vertical-align: middle; padding-right: 5px;"><br>
</p>
<h2>Node.js SDK</h2>
<p align="center"><a href="https://docs.vlm.run"><b>Website</b></a> | <a href="https://app.vlm.run/"><b>Platform</b></a> | <a href="https://docs.vlm.run/"><b>Docs</b></a> | <a href="https://docs.vlm.run/blog"><b>Blog</b></a> | <a href="https://discord.gg/AMApC2UzVY"><b>Discord</b></a>
</p>
<p align="center">
<a href="https://www.npmjs.com/package/vlmrun"><img alt="npm Version" src="https://img.shields.io/npm/v/vlmrun.svg"></a>
<a href="https://www.npmjs.com/package/vlmrun"><img alt="npm Downloads" src="https://img.shields.io/npm/dm/vlmrun.svg"></a>
<a href="https://www.npmjs.com/package/vlmrun"><img alt="npm Types" src="https://img.shields.io/npm/types/vlmrun.svg"></a><br>
<a href="https://github.com/vlm-run/vlmrun-node-sdk/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
<a href="https://discord.gg/AMApC2UzVY"><img alt="Discord" src="https://img.shields.io/badge/discord-chat-purple?color=%235765F2&label=discord&logo=discord"></a>
<a href="https://twitter.com/vlmrun"><img alt="Twitter Follow" src="https://img.shields.io/twitter/follow/vlmrun.svg?style=social&logo=twitter"></a>
</p>
</div>

The [VLM Run Node.js SDK](https://www.npmjs.com/package/vlmrun) is the official Node.js client for [VLM Run API platform](https://docs.vlm.run), providing a convenient way to interact with our REST APIs.

## 🚀 Getting Started

### Installation

```bash
# Using npm
npm install vlmrun

# Using yarn
yarn add vlmrun

# Using pnpm
pnpm add vlmrun
```

### Basic Usage

### Image Predictions

```typescript
import { VlmRun } from "vlmrun";

// Initialize the client
const client = new VlmRun({
  apiKey: "your-api-key",
});

// Process an image (using image url)
const imageUrl =
  "https://storage.googleapis.com/vlm-data-public-prod/hub/examples/document.invoice/invoice_1.jpg";
const response = await client.image.generate({
  images: [imageUrl],
  domain: "document.invoice",
  config: {
    jsonSchema: {
      type: "object",
      properties: {
        invoice_number: { type: "string" },
        total_amount: { type: "number" },
      },
    },
  },
});
console.log(response);

// Process an image passing zod schema
import { z } from "zod";

const imageUrl =
  "https://storage.googleapis.com/vlm-data-public-prod/hub/examples/document.invoice/invoice_1.jpg";

const schema = z.object({
  invoice_number: z.string(),
  total_amount: z.number(),
});

const response = await client.image.generate({
  images: [imageUrl],
  domain: "document.invoice",
  config: {
    responseModel: schema,
  },
});
const response = response.response as z.infer<typeof schema>;
console.log(response);

// Process an image (using local file path)
const response = await client.image.generate({
  images: ["tests/integration/assets/invoice.jpg"],
  model: "vlm-1",
  domain: "document.invoice",
});
console.log(response);
```

### Document Predictions

```typescript
import { VlmRun } from "vlmrun";

// Initialize the client
const client = new VlmRun({
  apiKey: "your-api-key",
});

// Upload a document
const file = await client.files.upload({
  filePath: "path/to/invoice.pdf",
});

// Process a document (using file id)
const response = await client.document.generate({
  fileId: file.id,
  model: "vlm-1",
  domain: "document.invoice",
});
console.log(response);

// Process a document (using url)
const documentUrl =
  "https://storage.googleapis.com/vlm-data-public-prod/hub/examples/document.invoice/google_invoice.pdf";
const response = await client.document.generate({
  url: documentUrl,
  model: "vlm-1",
  domain: "document.invoice",
});
console.log(response);

// Process a document passing zod schema
import { z } from "zod";

const schema = z.object({
  invoice_id: z.string(),
  total: z.number(),
  sub_total: z.number(),
  tax: z.number(),
  items: z.array(
    z.object({
      name: z.string(),
      quantity: z.number(),
      price: z.number(),
      total: z.number(),
    })
  ),
});

const response = await client.document.generate({
  url: documentUrl,
  domain: "document.invoice",
  config: { responseModel: schema },
});

const response = response.response as z.infer<typeof schema>;
console.log(response);
```

### Using Callback URLs for Async Processing

VLM Run supports callback URLs for asynchronous processing. When you provide a callback URL, the API will send a webhook notification to your endpoint when the prediction is complete.

```typescript
import { VlmRun } from "vlmrun";

// Initialize the client
const client = new VlmRun({
  apiKey: "your-api-key",
});

// Process a document with callback URL
const url =
  "https://storage.googleapis.com/vlm-data-public-prod/hub/examples/document.invoice/google_invoice.pdf";
const response = await client.document.generate({
  url: url,
  domain: "document.invoice",
  batch: true, // Enable batch processing for async execution
  callbackUrl: "https://your-webhook-endpoint.com/vlm-callback",
});

console.log(response.status); // "pending"
console.log(response.id); // Use this ID to track the prediction
```

#### Webhook Payload

When the prediction is complete, VLM Run will send a POST request to your callback URL with the following payload:

```json
{
  "id": "pred_abc123",
  "status": "completed",
  "response": {
    "invoice_id": "INV-001",
    "total": 1250.0,
    "items": []
  },
  "created_at": "2024-01-15T10:30:00Z",
  "completed_at": "2024-01-15T10:30:45Z"
}
```

### Document Predictions with Zod Definitions

```typescript
import { VlmRun } from "vlmrun";
import { z } from "zod";
// Initialize the client
const client = new VlmRun({
  apiKey: "your-api-key",
});

// Define enums and base schemas
enum PaymentStatus {
  PAID = "Paid",
  UNPAID = "Unpaid",
  PARTIAL = "Partial",
  OVERDUE = "Overdue",
}

enum PaymentMethod {
  CREDIT_CARD = "Credit Card",
  BANK_TRANSFER = "Bank Transfer",
  CHECK = "Check",
  CASH = "Cash",
  PAYPAL = "PayPal",
  OTHER = "Other",
}

const currencySchema = z
  .number()
  .min(0, "Currency values must be non-negative");

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format");

// Define address schema
const addressSchema = z.object({
  street: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  postal_code: z.string().nullable(),
  country: z.string().nullable(),
});

// Define line item schema
const lineItemSchema = z.object({
  description: z.string(),
  quantity: z.number().positive(),
  unit_price: currencySchema,
  total: currencySchema,
});

// Define company schema
const companySchema = z.object({
  name: z.string(),
  address: addressSchema.nullable(),
  tax_id: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable(),
});

// Define invoice schema using the definitions
const invoiceSchema = z.object({
  invoice_id: z.string(),
  invoice_date: dateSchema,
  due_date: dateSchema.nullable(),
  vendor: companySchema,
  customer: companySchema,
  items: z.array(lineItemSchema),
  subtotal: currencySchema,
  tax: currencySchema.nullable(),
  total: currencySchema,
  payment_status: z.nativeEnum(PaymentStatus).nullable(),
  payment_method: z.nativeEnum(PaymentMethod).nullable(),
  notes: z.string().nullable(),
});

const documentUrl =
  "https://storage.googleapis.com/vlm-data-public-prod/hub/examples/document.invoice/google_invoice.pdf";

const result = await client.document.generate({
  url: documentUrl,
  domain: "document.invoice",
  config: {
    responseModel: invoiceSchema,
    zodToJsonParams: {
      definitions: {
        address: addressSchema,
        lineItem: lineItemSchema,
        company: companySchema,
      },
      $refStrategy: "none",
    },
  },
});
```

### OpenAI-Compatible Chat Completions

The VLM Run SDK provides OpenAI-compatible chat completions through the agent endpoint. This allows you to use the familiar OpenAI API with VLM Run's powerful vision-language models.

```typescript
import { VlmRun } from "vlmrun";

// Initialize the client with the agent endpoint
const client = new VlmRun({
  apiKey: "your-api-key",
  baseURL: "https://agent.vlm.run/v1",
});

// Use OpenAI-compatible chat completions
const response = await client.agent.completions.create({
  model: "vlmrun-orion-1",
  messages: [{ role: "user", content: "Hello! How can you help me today?" }],
});

console.log(response.choices[0].message.content);
```

#### Streaming Responses

```typescript
const stream = await client.agent.completions.create({
  model: "vlmrun-orion-1",
  messages: [{ role: "user", content: "Tell me a story" }],
  stream: true,
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || "");
}
```

**Note:** The OpenAI SDK is an optional peer dependency. Install it with:

```bash
npm install openai
# or
yarn add openai
```

### System One (TypeSafe decisions)

`client.gateway.systemone` answers named questions about text, JSON, images and PDFs on `POST {gateway}/typesafe/v1/systemone`. Questions are TypeSafe Jev primitives — `noul` (yes/no), `choice` (a label), `score` (an ordered rubric) — and a **forestry** is a named, reusable set of those questions.

```typescript
import { VlmRun, forestry, noul, choice, score } from "vlmrun";

const client = new VlmRun({ apiKey: "your-api-key" });

const ticket = forestry("support-ticket", {
  urgent: noul("Is this time-sensitive?"),
  department: choice("Which team?", ["billing", "technical", "sales"]),
  severity: score("How severe?", ["minor", "normal", "major", "critical"]),
});

const result = await client.gateway.systemone.decide({
  state: "Invoice #44 was charged twice, I need this fixed today",
  forestry: ticket,
});

console.log(result.nouls.urgent.noul);
console.log(result.choices.department.choice);
console.log(result.scores.severity.score);
```

The list dialect from the Python SDK is accepted as well:

```typescript
const result = await client.gateway.systemone.decide({
  state: "Invoice #44 was charged twice",
  questions: [
    { id: "is_urgent", type: "noul", instructions: "Is this time-sensitive?" },
    { id: "department", type: "choice", options: ["billing", "technical", "sales"] },
  ],
});
```

A series of inputs — frames, a camera, a queue — goes through a stream. HTTP is the default; `transport: "ws"` opens one session on `{gateway}/typesafe/ws` so the question spec is sent once and reads are pipelined.

```typescript
const stream = await client.gateway.systemone.stream({
  forestry: ticket,
  state: "Is the door open?",
  transport: "ws",
  concurrency: 4,
});

try {
  for await (const decision of stream.map(frames)) {
    console.log(decision.index, decision.response.nouls.urgent.noul);
  }
} finally {
  await stream.close();
}
```

System One follows the gateway URL: `VLMRUN_GATEWAY_URL` (a `/v1` root), then `https://gateway.vlm.run/v1`, with `/v1` swapped for `/typesafe`. Override the TypeSafe root with `TYPESAFE_BASE_URL` when you need to. Websocket sessions need the optional `ws` peer:

```bash
npm install ws
# or
yarn add ws
```

### Realtime API: a reply per video frame

`client.realtime` streams frames over one websocket session on `WS /v1/ws` and returns a reply for each. It runs in Node.js, not in the browser, and needs the optional `ws` peer. Add `sharp` to send raw pixels:

```bash
npm install ws sharp
# or
yarn add ws sharp
```

```typescript
import { VlmRun, type RawFrame, type RealtimeSession } from "vlmrun";

const client = new VlmRun({ apiKey: "your-api-key" });

async function show(session: RealtimeSession) {
  for await (const reply of session) {
    const { content } = reply;
    switch (content.object) {
      case "img.transcribe.json":
        console.log(reply.data);
        break;
      case "img.transcribe.text":
        console.log(reply.text);
        break;
      case "img.detect.bboxes":
        for (const box of content.items) console.log(box.label, box.score, box.bbox_xywh);
        break;
      case "img.segment.masks":
        for (const mask of content.items) console.log(mask.label, mask.bbox_xywh, mask.track_id);
        break;
      case "img.pose.kpts":
        for (const person of content.items) console.log(person.score, person.kpts_xy);
        break;
      case "img.pose.hands3d":
        for (const hand of content.items) console.log(hand.side, hand.kpts_xyz);
        break;
      case "img.ocr.lines":
        for (const line of content.items) console.log(line.text, line.bbox_xywh);
        break;
      case "img.embed.vector":
        console.log(content.embedding.length);
        break;
      default:
        console.log(content);
    }
  }
}

async function stream(frames: AsyncIterable<RawFrame>) {
  const session = await client.realtime.connect("roboflow/rfdetr-large", { fps: 5 });
  const send = async () => {
    for await (const frame of frames) await session.send(frame);
    await session.close();
  };
  try {
    await Promise.all([send(), show(session)]);
  } finally {
    console.log(await session.close()); // session.stats
  }
}
```

The [realtime example](./examples/realtime.ts) decodes a video into these frames with `ffmpeg`. Boxes, points and polygons are normalized to `[0, 1]`.

| Frame | Sent as |
| --- | --- |
| `{ data, width, height, channels? }` | raw 8-bit pixels, RGB by default, encoded as JPEG (needs `sharp`) |
| a `sharp` instance | encoded as JPEG |
| `Buffer` / `Uint8Array` | already encoded image bytes, sent as they are |
| `string` | an image file path, sent as it is |

| `content.object` | Models |
| --- | --- |
| `img.transcribe.json` | `google/gemma4-e2b-it` with a `responseFormat` |
| `img.detect.bboxes` | `roboflow/rfdetr-large` |
| `img.segment.masks` | `facebook/sam3.1` (with a `prompt`; `method: "track"` adds `track_id`), `roboflow/rfdetr-seg-large` |
| `img.pose.kpts` | `usyd-community/vitpose-plus-large` |
| `img.pose.hands3d` | `geopavlakos/hamer` |
| `img.ocr.lines` | `paddleocr/pp-ocrv6` |
| `img.embed.vector` | `google/embeddinggemma-2` |

| `connect(model, options)` | Does |
| --- | --- |
| `method` | the model's method (default: the model's default) |
| `prompt`, `responseFormat` | text sent with every frame; a Zod schema, or a `response_format` object |
| `fps` | frames per second to send (default and cap: the session's `max_fps`) |
| `edge` | `"us-west"` or `"us-east"` to ask for that edge, or `"none"` to stay on the gateway (default: the nearest edge with room) |
| `region` | `"us-west"`, `"us-central"` or `"us-east"` (default: the nearest) |
| `extraBody` | other `session.create` fields, e.g. `{ max_tokens: 64 }` |
| `onQueued`, `signal` | called with the queue position while waiting; an `AbortSignal` to stop waiting |

| `RealtimeSession` | Does |
| --- | --- |
| `send(frame)` | sends a frame at the next slot at `fps` |
| `offer(frame)` | sends only if a slot is free now; call it per frame of a live source |
| `for await (const reply of session)`, `next()` | one `RealtimeReply` (`frameId`, `content`, `latencyMs`, `text`, `data`) per frame; keeps the newest 256 unread |
| `latest`, `dropped`, `errors` | the last reply, how many frames the server dropped, per-frame errors |
| `close()` | ends the session and returns `session.stats`; always call it |

A refused or broken session throws a `RealtimeError` with `error_type` and `retry_after`.

## 🛠️ Examples

Check out the [examples](./examples) directory for more detailed usage examples:

- [Models](./examples/models.ts) - List available models
- [Files](./examples/files.ts) - Upload and manage files
- [Predictions](./examples/predictions.ts) - Make predictions with different types of inputs
- [Feedback](./examples/feedback.ts) - Submit feedback for predictions
- [System One](./examples/systemone.ts) - Typed forestries over HTTP and websockets
- [Realtime](./examples/realtime.ts) - Stream a video and get a reply per frame

## 🔑 Authentication

To use the VLM Run API, you'll need an API key. You can obtain one by:

1. Create an account at [VLM Run](https://app.vlm.run)
2. Navigate to dashboard Settings -> API Keys

Then use it to initialize the client:

```typescript
const client = new VlmRun({
  apiKey: "your-api-key",
});
```

## 📚 Documentation

For detailed documentation and API reference, visit our [documentation site](https://docs.vlm.run).

## 🤝 Contributing

We welcome contributions! Please check out our [contributing guidelines](docs/CONTRIBUTING.md) for details.

## 📝 License

This project is licensed under the Apache-2.0 License - see the [LICENSE](LICENSE) file for details.
