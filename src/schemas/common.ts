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
export function allowsAttachments(message: {role: string; attachments: {mediaType: string}[]}) {
  return !message.attachments.length || message.role === "user" ||
    (message.role === "tool" && message.attachments.every(a =>
      a.mediaType === "image/png" || a.mediaType === "image/jpeg"));
}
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
  if (!allowsAttachments(message))
    ctx.addIssue({code: "custom", path: ["attachments"], message: "Only user messages or image tool results may carry attachments"});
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
