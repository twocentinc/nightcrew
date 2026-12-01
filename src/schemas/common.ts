import { z } from "zod";

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const uuid = z.uuid().toLowerCase();
export const timestamp = z.iso.datetime();
export const toolID = id;
export const attachmentSchema = z.strictObject({
  name: z.string().min(1).max(255),
  mediaType: z.enum([
    "text/plain",
    "application/json",
    "audio/wav",
    "image/png",
    "image/jpeg",
  ]),
  dataBase64: z.string().max(12_000_000),
});
export const userMessageSchema = z.strictObject({
  messageID: uuid,
  thinking: z.boolean().optional(),
  content: z.string().max(262144),
  attachments: z.array(attachmentSchema).max(16).default([]),
});
export const toolCallSchema = z.strictObject({
  callID: id,
  name: z.string().max(128),
  arguments: z.string().max(64000),
});
export const messageSchema = z.strictObject({
  messageID: uuid,
  thinking: z.boolean().optional(),
  reasoningContent: z.string().max(1048576).optional(),
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().max(1048576),
  attachments: z.array(attachmentSchema).max(16).default([]),
  toolCalls: z.array(toolCallSchema).max(32).default([]),
  toolCallID: id.nullable().default(null),
}).superRefine((message, ctx) => {
  if (message.role !== "user" && message.attachments.length)
    ctx.addIssue({code: "custom", path: ["attachments"], message: "Only user messages may carry attachments"});
  if (message.role !== "assistant" && message.toolCalls.length)
    ctx.addIssue({code: "custom", path: ["toolCalls"], message: "Only assistant messages may call tools"});
  if (message.role === "tool" ? !message.toolCallID : message.toolCallID !== null)
    ctx.addIssue({code: "custom", path: ["toolCallID"], message: "Only tool results must reference a tool call"});
});
export const pageSchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
});
export const functionToolSchema = z.strictObject({
  name: z.string().min(1).max(128),
  description: z.string().max(2000),
  parameters: z.record(z.string(), z.json()),
});
export const samplingSchema = z.strictObject({
  temperature: z.number().min(0).max(2).default(0.7),
  topP: z.number().min(0).max(1).optional(),
  topK: z.number().int().min(0).max(1000).optional(),
  minP: z.number().min(0).max(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  repeatPenalty: z.number().min(0).max(2).optional(),
});
export const chatInputSchema = z.strictObject({
  skillIDs: z.array(id).max(40).default([]),
  conversationID: id,
  modelID: id.optional(),
  messages: z.array(messageSchema).min(1).max(1000),
  tools: z.array(functionToolSchema).max(64).default([]),
  timeoutMs: z.number().int().min(1000).max(600000).default(120000),
  maxOutputTokens: z.number().int().min(1).max(32768).default(4096),
  sampling: samplingSchema.default(() => samplingSchema.parse({})),
  parallelToolCalls: z.boolean().optional(),
});
export type Message = z.infer<typeof messageSchema>;
export type UserMessage = z.infer<typeof userMessageSchema>;
export type ChatInput = z.infer<typeof chatInputSchema>;
export const terminal = (state: string) =>
  [
    "completed",
    "invalidOutput",
    "failed",
    "cancelled",
    "timedOut",
    "interrupted",
  ].includes(state);
export const now = () => new Date().toISOString();
export const isImageAttachment = (
  a: Pick<Message["attachments"][number], "mediaType">,
) => a.mediaType === "image/png" || a.mediaType === "image/jpeg";

// Validate the image envelope and dimensions before handing decoding to llama.cpp.
// Bound decoded work as well as the existing compressed-byte limit.
export function validateImage(
  data: Buffer,
  mediaType: "image/png" | "image/jpeg",
) {
  let width = 0,
    height = 0;
  if (mediaType === "image/png") {
    if (
      !data
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      throw new Error("Invalid PNG signature");
    let header = false,
      pixels = false,
      ended = false;
    for (let offset = 8; offset + 12 <= data.length; ) {
      const length = data.readUInt32BE(offset);
      const end = offset + 12 + length;
      if (end > data.length) throw new Error("Truncated PNG chunk");
      const type = data.toString("ascii", offset + 4, offset + 8);
      if (!header) {
        if (type !== "IHDR" || length !== 13)
          throw new Error("Invalid PNG header");
        width = data.readUInt32BE(offset + 8);
        height = data.readUInt32BE(offset + 12);
        header = true;
      } else if (type === "IHDR") throw new Error("Duplicate PNG header");
      if (type === "IDAT" && length > 0) pixels = true;
      if (type === "IEND") {
        if (length !== 0 || end !== data.length)
          throw new Error("Invalid PNG end");
        ended = true;
        break;
      }
      offset = end;
    }
    if (!header || !pixels || !ended) throw new Error("Incomplete PNG");
  } else {
    if (
      data.length < 4 ||
      data.readUInt16BE(0) !== 0xffd8 ||
      data.readUInt16BE(data.length - 2) !== 0xffd9
    )
      throw new Error("Invalid JPEG signature");
    let scan = false;
    for (let offset = 2; offset + 4 <= data.length; ) {
      if (data[offset++] !== 0xff) throw new Error("Invalid JPEG marker");
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (offset + 2 > data.length) throw new Error("Truncated JPEG");
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length)
        throw new Error("Truncated JPEG segment");
      if (marker === 0xda) {
        scan = true;
        break;
      }
      if ([0xc0, 0xc1, 0xc2].includes(marker!)) {
        if (length < 8) throw new Error("Invalid JPEG frame");
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
      }
      offset += length;
    }
    if (!scan) throw new Error("Missing JPEG scan");
  }
  if (
    !width ||
    !height ||
    width > 8192 ||
    height > 8192 ||
    width * height > 24_000_000
  )
    throw new Error(
      "Image must be at most 8192 pixels per side and 24 megapixels",
    );
}

export function validateAttachments(
  messages: Pick<Message, "content" | "attachments" | "role">[],
  kind: "chat" | "audio",
  projectorPath?: string | null,
) {
  for (const m of messages) {
    let bytes = 0;
    for (const a of m.attachments) {
      if (m.role !== "user")
        throw new Error("Only user messages may carry attachments");
      const data = Buffer.from(a.dataBase64, "base64");
      if (data.toString("base64") !== a.dataBase64)
        throw new Error("Non-canonical base64");
      bytes += data.length;
      if (isImageAttachment(a)) {
        if (kind !== "chat" || !projectorPath)
          throw new Error("Image input requires a chat model with a projector");
        validateImage(data, a.mediaType as "image/png" | "image/jpeg");
      } else if (a.mediaType === "audio/wav") {
        if (
          kind !== "audio" ||
          data.length < 44 ||
          data.toString("ascii", 0, 4) !== "RIFF" ||
          data.toString("ascii", 8, 12) !== "WAVE"
        )
          throw new Error("Unsupported audio input");
        if (data.readUInt32LE(4) + 8 !== data.length)
          throw new Error("Invalid WAV length");
        let fmt = false,
          pcm = false;
        for (let offset = 12; offset + 8 <= data.length; ) {
          const name = data.toString("ascii", offset, offset + 4);
          const size = data.readUInt32LE(offset + 4);
          const end = offset + 8 + size;
          if (end > data.length) throw new Error("Invalid WAV chunk");
          if (name === "fmt ") {
            if (
              size < 16 ||
              data.readUInt16LE(offset + 8) !== 1 ||
              ![1, 2].includes(data.readUInt16LE(offset + 10)) ||
              ![8, 16, 24, 32].includes(data.readUInt16LE(offset + 22))
            )
              throw new Error("PCM WAV required");
            fmt = true;
          }
          if (name === "data" && size > 0) pcm = true;
          offset = end + (size % 2);
        }
        if (!fmt || !pcm) throw new Error("PCM WAV required");
      } else {
        if (kind === "audio") throw new Error("Audio turns accept only WAV");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (a.mediaType === "application/json") {
          const value: unknown = JSON.parse(text);
          const depth = (v: unknown, n = 0): void => {
            if (n > 20) throw new Error("JSON attachment exceeds depth limit");
            if (v && typeof v === "object")
              for (const x of Object.values(v)) depth(x, n + 1);
          };
          depth(value);
        }
      }
    }
    if (bytes > 8 * 1024 * 1024) throw new Error("Attachments exceed 8 MB");
  }
  if (
    kind === "audio" &&
    (messages.at(-1)?.attachments.length !== 1 ||
      messages.at(-1)?.attachments[0]?.mediaType !== "audio/wav")
  )
    throw new Error("Audio turn requires exactly one WAV attachment");
}
export const resultSchema = z.object({
  text: z.string(),
  reasoningContent: z.string().max(1048576).optional(),
  toolCalls: z.array(toolCallSchema),
  usage: z.object({
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
  }),
});
export const runErrorSchema = z
  .strictObject({ code: z.string().max(128), message: z.string().max(2000) })
  .nullable();
export const chatDetailSchema = z.object({
  requestID: id,
  conversationID: id,
  modelID: id.optional(),
  state: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  messages: z.array(messageSchema).default([]),
  result: resultSchema.nullable(),
  error: runErrorSchema,
});
export const toolSchema = z.object({
  toolID: id,
  description: z.string(),
  parameters: z.record(z.string(), z.json()),
});
export const streamEventSchema = z.object({
  eventID: z.number().int().nonnegative(),
  type: z.string(),
  at: timestamp,
  resourceID: id,
  turnID: z.string().uuid().nullable(),
  data: z.json(),
});
export const pageOutput = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const revision = z.number().int().positive();
