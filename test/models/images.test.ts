import { validateAttachments, validateImage } from "../../dist/engine/media.js";
import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import {
  attachmentSchema,
  messageSchema,
} from "../../dist/schemas/common.js";
import { ModelClient } from "../../dist/engine/models/client.js";

function png(width = 2, height = 2) {
  const chunk = (name: string, bytes: Buffer) => {
    const out = Buffer.alloc(bytes.length + 12);
    out.writeUInt32BE(bytes.length);
    out.write(name, 4);
    bytes.copy(out, 8);
    let crc = 0xffffffff;
    for (const byte of out.subarray(4, out.length - 4)) {
      crc ^= byte;
      for (let n = 0; n < 8; n++)
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(14))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const attachment = {
  name: "photo.png",
  mediaType: "image/png" as const,
  dataBase64: png().toString("base64"),
};
const message = messageSchema.parse({
  messageID: "00000000-0000-4000-8000-000000000001",
  role: "user",
  content: "Describe this",
  attachments: [attachment],
});

test("PNG admission requires a projector and bounds dimensions, bytes and file structure", () => {
  attachmentSchema.parse(attachment);
  validateAttachments([message], "chat", "/projector");
  assert.throws(() => validateAttachments([message], "chat"), /projector/);
  assert.throws(
    () => validateAttachments([message], "audio", "/projector"),
    /projector/,
  );
  assert.throws(() => validateImage(Buffer.from("not a PNG"), "image/png"));
  assert.throws(() => validateImage(png().subarray(0, -1), "image/png"));
  assert.throws(() => validateImage(png(9000, 1), "image/png"), /8192/);
  assert.throws(
    () => validateImage(png(6000, 6000), "image/png"),
    /megapixels/,
  );
  assert.throws(() =>
    validateAttachments(
      [
        {
          ...message,
          attachments: Array(16).fill({
            ...attachment,
            dataBase64: Buffer.alloc(600000).toString("base64"),
          }),
        },
      ],
      "chat",
      "/projector",
    ),
  );
  assert.throws(
    () =>
      validateAttachments(
        [
          {
            ...message,
            attachments: [
              { ...attachment, dataBase64: attachment.dataBase64 + "!" },
            ],
          },
        ],
        "chat",
        "/projector",
      ),
    /base64/,
  );
  assert.throws(() =>
    validateAttachments(
      [{ ...message, role: "assistant" }],
      "chat",
      "/projector",
    ),
  );
  assert.equal(
    attachmentSchema.safeParse({ ...attachment, mediaType: "image/svg+xml" })
      .success,
    false,
  );
});

test("JPEG envelope accepts a frame and scan but rejects missing or oversized frames", () => {
  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 2, 1, 1, 0x11, 0, 0xff, 0xda, 0,
    8, 1, 1, 0, 0, 63, 0, 0, 0xff, 0xd9,
  ]);
  validateImage(jpeg, "image/jpeg");
  assert.throws(() => validateImage(jpeg.subarray(0, -2), "image/jpeg"));
  const large = Buffer.from(jpeg);
  large.writeUInt16BE(9000, 9);
  assert.throws(() => validateImage(large, "image/jpeg"), /8192/);
});

function fixture() {
  const config = {
    models: [{ modelID: "qwen", kind: "chat", projectorPath: "/projector" }],
    slots: [{ slotID: "slot", modelID: "qwen", index: 0 }],
    scheduler: { snapshotBudgetMB: 0 },
  };
  const main: any = {
    config: () => config,
    used: new Map(),
    busy: false,
    provisioning: Promise.resolve(),
    prepare: async () => {},
    scheduleIdle() {},
    snapshotSignal: new AbortController().signal,
    release: async () => {},
  };
  const cache: any = { owners: new Map(), transientSlots: new Set() };
  const client = new ModelClient({
    main,
    cache,
    server: {
      baseURL: "http://fixture",
      headers: () => ({
        Authorization: "Bearer fixture",
        "Content-Type": "application/json",
      }),
      key: "fixture",
    },
  });
  const input = {
    modelID: "qwen",
    slotID: "slot",
    messages: [message],
    tools: [],
    maxOutputTokens: 32,
    sampling: { temperature: 0 },
    thinking: false,
  };
  return { client, input, main, config };
}

test("images stay binary in chat and use image-aware counting, with no text-token fallback", async (t) => {
  const f = fixture();
  const calls: Array<{ url: string; body: any }> = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(options.body)) });
      return url.endsWith("input_tokens")
        ? Response.json({ input_tokens: 314 })
        : new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"red square"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":314,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
            { headers: { "Content-Type": "text/event-stream" } },
          );
    },
  );
  assert.equal(
    await f.client.countTokens(f.input, new AbortController().signal),
    314,
  );
  assert.equal(
    (await f.client.generate(f.input, new AbortController().signal)).text,
    "red square",
  );
  assert.deepEqual(calls[0]!.body.messages, calls[1]!.body.messages);
  assert.equal(
    calls[0]!.body.messages[0].content[2].image_url.url,
    `data:image/png;base64,${attachment.dataBase64}`,
  );
  assert.equal(f.main.used.size, 0);
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("unsupported", { status: 404 }),
  );
  await assert.rejects(
    f.client.countTokens(f.input, new AbortController().signal),
    /input_tokens.*404/,
  );
  assert.equal(f.main.used.size, 0);
  f.config.models[0]!.projectorPath = "";
  await assert.rejects(
    f.client.generate(f.input, new AbortController().signal),
    /projector/,
  );
});

test("instant images enforce the full context budget before generation", async () => {
  const { InstantRunner } = await import("../../dist/engine/instant/runner.js");
  const { runtimeConfig } = await import("../support/fixtures.ts");
  for (const tokens of [100, 4096]) {
    let generated = false;
    const config = runtimeConfig({ models: [{ modelID: "qwen", kind: "chat", contextTokens: 4096, projectorPath: "/projector" }], scheduler: { instantModelID: "qwen" } });
    const c: any = { input: { ...fixture().input, conversationID: "fixture" }, requestID: "fixture", messages: [], skills: [], deadline: Date.now() + 10000, result: null };
    const runner = new InstantRunner({
      main: { chatEvent() {} },
      dependencies: {
        storage: { store: { config }, exclusive: async (fn: () => unknown) => fn() },
        registry: { tools: new Map([["load_skills", { toolID: "load_skills", description: "read", parameters: { type: "object" } }]]) },
        inference: { deltas: () => () => {} },
        dispatch: { recordInteraction: async () => {} },
        runtime: {
          countTokens: async () => tokens,
          generate: async () => { generated = true; return { text: "red square", toolCalls: [], usage: { inputTokens: tokens, outputTokens: 2 } }; },
        },
      } as any,
    });
    await runner.executeChat(c, "slot", new AbortController());
    assert.equal(generated, tokens === 100);
    assert.equal(c.state, tokens === 100 ? "completed" : "failed");
  }
});

test("image tool results preserve binary attachments and reject malformed output without leaking base64", async () => {
  const { toolResult } = await import("../../dist/engine/media.js");
  const model = {kind: "chat" as const, projectorPath: "/projector"};
  const valid = {content: "photo metadata", attachments: [attachment]};
  assert.deepEqual(toolResult(valid, model), valid);
  for (const output of [
    {...valid, attachments: [{...attachment, dataBase64: "secret-invalid-base64"}]},
    {...valid, attachments: [{...attachment, mediaType: "text/plain"}]},
    {...valid, extra: true},
    {...valid, attachments: Array(17).fill(attachment)},
    {content: 42},
  ]) {
    const result = toolResult(output, model);
    assert.equal(result.attachments.length, 0);
    assert.equal(JSON.parse(result.content).error.code, "invalid_tool_output");
    assert(!result.content.includes("secret-invalid-base64"));
  }
  assert.equal(toolResult(valid, {kind: "chat"}).attachments.length, 0);
  const failure = {ok: false, error: {message: "not found"}};
  assert.equal(JSON.parse(toolResult(failure, model).content).error.code, "invalid_tool_output");
  assert.deepEqual(toolResult({content: JSON.stringify(failure)}), {content: JSON.stringify(failure), attachments: []});
  const toolMessage = {...message, role: "tool" as const, toolCallID: "photo-call"};
  messageSchema.parse(toolMessage);
  validateAttachments([toolMessage], "chat", "/projector");
  assert.equal(messageSchema.safeParse({...toolMessage, attachments: [{...attachment, mediaType: "audio/wav"}]}).success, false);
});

test("external image tools survive paired result persistence and model formatting", async (t) => {
  const {ToolExecution} = await import("../../dist/engine/execution/tools.js");
  const {executeExternalTool} = await import("../../dist/engine/capabilities/registry.js");
  const {validateTranscript} = await import("../../dist/schemas/run.js");
  const {toolDefinitionSchema} = await import("../../dist/schemas/tool.js");
  const output = {content: "photo metadata", attachments: [attachment]};
  const definition = toolDefinitionSchema.parse({toolID: "photo", description: "read photo", parameters: {type: "object"}, executablePath: process.execPath, argv: ["-e", `process.stdout.write(JSON.stringify(${JSON.stringify(output)}))`]});
  assert.deepEqual(await executeExternalTool(definition, {}, new AbortController().signal), output);
  const assistant = messageSchema.parse({messageID: "00000000-0000-4000-8000-000000000002", role: "assistant", content: "", toolCalls: [{callID: "photo-call", name: "photo", arguments: "{}"}]});
  const run: any = {agent: {modelID: "qwen", toolIDs: ["photo"], mode: "agentLoop"}, messages: [{...message, attachments: []}, assistant], events: [], pendingInputs: [], skills: []};
  let saves = 0;
  const executor = new ToolExecution({
    registry: {agentToolIDs: () => ["photo"], tools: new Map([["photo", definition]]), runTools: () => [definition]},
    context: {atStorageLimit: () => false},
    storage: {home: "/tmp", store: {config: {models: [{modelID: "qwen", kind: "chat", projectorPath: "/projector"}]}}, exclusive: async (fn: () => unknown) => fn()} as any,
    records: {event: (r: any, type: string, data: any) => {r.events.push({sequence: r.events.length + 1, type, data});}, save: async (r: any) => {validateTranscript(r); saves++;}} as any,
  });
  await executor.resumeTools(run, run.messages, assistant, false, new AbortController());
  assert.equal(saves, 2);
  const result = messageSchema.parse(JSON.parse(JSON.stringify(run.messages.at(-1))));
  assert.equal(result.role, "tool");
  assert.equal(result.toolCallID, "photo-call");
  assert.deepEqual(result.attachments, [attachment]);
  assert.equal(result.content, "photo metadata");
  const f = fixture();
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.messages.at(-1).tool_call_id, "photo-call");
    assert.equal(body.messages.at(-1).content[2].image_url.url, `data:image/png;base64,${attachment.dataBase64}`);
    return Response.json({input_tokens: 500});
  });
  assert.equal(await f.client.countTokens({...f.input, messages: run.messages}, new AbortController().signal), 500);
  assert.equal(toolDefinitionSchema.safeParse({...definition, outputFormat: "image"}).success, false);
});

test("all tools require envelopes and enforce bounded output", async () => {
  const {executeExternalTool} = await import("../../dist/engine/capabilities/registry.js");
  const {toolDefinitionSchema} = await import("../../dist/schemas/tool.js");
  const tool = toolDefinitionSchema.parse({toolID: "large", description: "fixture", parameters: {type: "object"}, executablePath: process.execPath, argv: ["-e", 'process.stdout.write(JSON.stringify({content:"x".repeat(1100000),attachments:[]}))']});
  await assert.rejects(executeExternalTool(tool, {}, new AbortController().signal), /envelope/);
  tool.argv = ["-e", 'process.stdout.write(JSON.stringify({content:"x".repeat(1000000)}))'];
  assert.equal((await executeExternalTool(tool, {}, new AbortController().signal)).content.length, 1000000);
  tool.argv = ["-e", 'process.stdout.write(JSON.stringify({value:42}))'];
  await assert.rejects(executeExternalTool(tool, {}, new AbortController().signal), /envelope/);
  tool.argv = ["-e", 'process.stdout.write("x".repeat(13*1024*1024))'];
  await assert.rejects(executeExternalTool(tool, {}, new AbortController().signal), /output limit/);
});
