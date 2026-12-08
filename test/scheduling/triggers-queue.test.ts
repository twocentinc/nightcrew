import { settings, agentDraft } from "../support/fixtures.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Storage } from "../../dist/storage/store.js";
import { initializeHome } from "../../dist/storage/config.js";
import { Service } from "../../dist/engine/service.js";
import { manage as rawmanage } from "../../dist/utils/commands/management.js";
const manage: (...args: Parameters<typeof rawmanage>) => Promise<any> =
  rawmanage;
import {
  nextFireAt,
  scheduleSchema,
} from "../../dist/engine/scheduling/schedule.js";

async function fixture(t: import("node:test").TestContext) {
  const home = await mkdtemp(path.join(tmpdir(), "nc-trigger-"));
  await initializeHome(
    home,
    settings.parse({
      host: "127.0.0.1",
      port: 6970,
      interactionCooldownMs: 0,
      models: [
        {
          contextTokens: 1024,
          modelID: "qwen",
          kind: "chat" as const,
          weightsPath: "/unused",
          projectorPath: null,
          idleUnloadMs: 0,
        },
      ],

      hooks: [],
    }),
  );
  const calls: any[] = [],
    state = { away: false };
  let service!: Service;
  const start = async () => {
    service = new Service(
      new Storage(home),
      {
        status: () => [],
        close: async () => {},
        generate: async (input) => {
          calls.push(input);
          return {
            text: "done",
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
      async () => ({
        state: state.away ? "away" : "present",
        reason: "test",
        observedAt: new Date().toISOString(),
        samplingHealthy: true,
        diagnostic: null,
      }),
    );
    await service.initialize();
  };
  await start();
  t.after(async () => {
    await service.close();
    await rm(home, { recursive: true, force: true });
  });
  await service.createAgent(
    agentDraft.parse({
      agentID: "reviewer",
      name: "reviewer",
      systemPrompt: "Review",
      mode: "singleTurn",
      modelID: "qwen",
      executionClass: "background",
      enabled: true,
      toolIDs: [],
      skillIDs: [],
      timeoutMs: 30000,
      thinking: false,
      sampling: { temperature: 0 },
      maxOutputTokens: 32,
    }),
  );
  const invoke = (
    command: string,
    resourceID: string | undefined = undefined,
    request = {},
    extra = {},
  ) => manage(service, { command, resourceID, request, ...extra });
  const create = (triggerID?: any, queuePolicy = "skip") =>
    invoke("triggers create", undefined, {
      trigger: {
        triggerID,
        name: triggerID,
        agentID: "reviewer",
        enabled: true,
        queuePolicy,
        schedule: { type: "interval" as const, everyMs: 60000 },
        message: { content: "check", attachments: [] },
      },
    });
  return {
    home,
    calls,
    state,
    get service() {
      return service;
    },
    invoke,
    create,
    restart: async () => {
      await service.close();
      await start();
    },
  };
}
async function until(fn?: any) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await delay(20);
  }
  throw Error("Timed out");
}

test("fixed intervals and cron use explicit zones, skip missed ticks, and handle DST", () => {
  const anchor = "2026-01-01T00:00:00.000Z";
  assert.equal(
    nextFireAt(
      { type: "interval" as const, everyMs: 60000 },
      anchor,
      Date.parse("2026-01-01T00:10:10Z"),
    ),
    "2026-01-01T00:11:00.000Z",
  );
  assert.equal(nextFireAt({ type: "manual" as const }, anchor), null);
  const cron = {
    type: "cron" as const,
    expression: "30 2 * * *",
    timezone: "America/New_York",
  };
  assert.equal(
    nextFireAt(cron, anchor, Date.parse("2026-03-08T06:59:00Z")),
    "2026-03-08T07:30:00.000Z",
  );
  assert.equal(
    nextFireAt(
      { ...cron, expression: "30 1 * * *" },
      anchor,
      Date.parse("2026-11-01T05:30:00Z"),
    ),
    "2026-11-02T06:30:00.000Z",
  );
  assert.equal(
    nextFireAt(
      {
        type: "cron" as const,
        expression: "*/15 9-17 * * 1-5",
        timezone: "UTC",
      },
      anchor,
      Date.parse("2026-01-02T09:00:00Z"),
    ),
    "2026-01-02T09:15:00.000Z",
  );
  for (const expression of [
    "* * * * * * *",
    "61 * * * *",
    "*/0 * * * *",
    "0 0 32 * *",
  ])
    assert.equal(
      scheduleSchema.safeParse({ ...cron, expression }).success,
      false,
    );
  assert.equal(
    scheduleSchema.safeParse({ ...cron, timezone: "invalid/zone" }).success,
    false,
  );
});

test("trigger CRUD keeps revisions and anchors, rejects dangling agents, and leaves accepted work intact", async (t) => {
  const f = await fixture(t);
  const created = await f.create("timer");
  const original = created.item;
  const renamed = await f.invoke("triggers update", "timer", {
    changes: { name: "renamed" },
  });
  assert.equal(renamed.item.enabled, true);
  assert.equal(renamed.item.queuePolicy, "skip");
  assert.deepEqual(renamed.item.message, original.message);
  assert.equal(renamed.item.anchorAt, original.anchorAt);
  await assert.rejects(
    f.invoke("triggers update", "timer", {
      expectedRevision: 1,
      changes: { name: "stale" },
    }),
    /expectedRevision/,
  );
  const fired = await f.invoke("triggers fire", "timer", {
    occurrenceID: randomUUID(),
  });
  assert.equal(fired.outcome, "queued");
  assert.equal(
    (await f.invoke("triggers get", "timer")).item.anchorAt,
    original.anchorAt,
  );
  const info = (await f.invoke("triggers get", "timer")).item;
  assert.ok(info.nextFireAt);
  assert.equal(info.automaticDispatchEnabled, true);
  assert.ok(info.blockers.includes("unfinished_trigger_run"));
  await assert.rejects(
    f.invoke(
      "agents delete",
      "reviewer",
      { agentVersion: 1 },
      { yes: true },
    ),
    /trigger agent reference/,
  );
  await f.invoke("triggers update", "timer", {
    changes: { enabled: false },
  });
  assert.equal((await f.invoke("triggers get", "timer")).item.nextFireAt, null);
  await assert.rejects(f.invoke("triggers fire", "timer"), /trigger_disabled/);
  await f.invoke(
    "triggers delete",
    "timer",
    {},
    { yes: true },
  );
  const run = await f.service.run(fired.runID);
  assert.equal(run.state, "queued");
  assert.equal(run.triggerSource!.definition.name, "renamed");
});

test("trigger admission deduplicates, skips, coalesces only pending input and persists holds across restart", async (t) => {
  const f = await fixture(t);
  await f.create("timer");
  const occurrenceID = randomUUID();
  const first = await f.invoke("triggers fire", "timer", { occurrenceID });
  assert.equal(
    (await f.invoke("triggers fire", "timer", { occurrenceID })).outcome,
    "replayed",
  );
  await assert.rejects(
    f.invoke("triggers fire", "timer", {
      occurrenceID,
      message: { content: "changed", attachments: [] },
    }),
    /message_conflict/,
  );
  const skippedID = randomUUID();
  assert.equal(
    (await f.invoke("triggers fire", "timer", { occurrenceID: skippedID }))
      .outcome,
    "skipped",
  );
  let run = await f.service.run(first.runID);
  await f.invoke("runs pause", run.runID, {});
  await f.restart();
  run = await f.service.run(first.runID);
  assert.equal(run.held, true);
  assert.equal(run.state, "paused");
  await f.invoke("runs cancel", run.runID);
  assert.equal(
    (await f.invoke("triggers fire", "timer", { occurrenceID: skippedID }))
      .outcome,
    "queued",
  );
  await f.create("merged", "coalesce");
  const a = await f.invoke("triggers fire", "merged", {
    occurrenceID: randomUUID(),
  });
  const latest = randomUUID();
  assert.equal(
    (
      await f.invoke("triggers fire", "merged", {
        occurrenceID: latest,
        message: { content: "latest", attachments: [] },
      })
    ).outcome,
    "coalesced",
  );
  run = await f.service.run(a.runID);
  assert.equal(run.messages.filter((m?: any) => m.role === "user").length, 2);
  const before = await readFile(
    path.join(f.home, "runs", a.runID, "state.json"),
  );
  await f.invoke(
    "triggers fire",
    "merged",
    { message: { content: "dry", attachments: [] } },
    { dryRun: true },
  );
  assert.deepEqual(
    await readFile(path.join(f.home, "runs", a.runID, "state.json")),
    before,
  );
  assert.equal(
    (await f.invoke("triggers fire", "merged", { occurrenceID: latest }))
      .outcome,
    "replayed",
  );
  // Hold all other work, then release only the coalesced run while away.
  for (const item of (await f.invoke("runs list")).items.filter((r?: any) =>
    ["queued", "paused"].includes(r.execution.state),
  )) {
    await f.invoke("runs pause", item.runID, {

    });
  }
  f.state.away = true;
  f.service.presence = { ...f.service.presence, state: "away" };
  run = await f.service.run(a.runID);
  await f.invoke("runs resume", a.runID, {});
  await until(async () => (await f.service.run(a.runID)).state === "completed");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    f.calls[0].messages
      .filter((m?: any) => m.role === "user")
      .map((m?: any) => m.content),
    ["latest"],
  );
  run = await f.service.run(a.runID);
  await assert.rejects(
    f.invoke("runs pause", a.runID, {}),
    /run_not_pending/,
  );
});

test("concurrent skip firing admits one run and enqueue preserves distinct submissions", async (t) => {
  const f = await fixture(t);
  await f.create("skip");
  const outcomes = await Promise.all(
    Array.from({ length: 5 }, () =>
      f.invoke("triggers fire", "skip", { occurrenceID: randomUUID() }),
    ),
  );
  assert.equal(outcomes.filter((x) => x.outcome === "queued").length, 1);
  assert.equal(outcomes.filter((x) => x.outcome === "skipped").length, 4);
  await f.create("enqueue", "enqueue");
  const runs = await Promise.all(
    Array.from({ length: 3 }, () =>
      f.invoke("triggers fire", "enqueue", { occurrenceID: randomUUID() }),
    ),
  );
  assert.equal(new Set(runs.map((x) => x.runID)).size, 3);
  const run = await f.service.run(runs[0].runID);
  await assert.rejects(
    f.invoke("runs pause", run.runID, { expectedRevision: run.revision + 1 }),
    /expectedRevision/,
  );
});

test("cron syntax and calendar validation follow cron-parser", () => {
  const anchor = "2026-01-01T00:00:00.000Z";
  for (const expression of ["@hourly", "0 9 * JAN MON", "*/10 * * * * *"])
    assert.equal(
      scheduleSchema.safeParse({ type: "cron", expression, timezone: "UTC" })
        .success,
      true,
    );
  assert.equal(
    scheduleSchema.safeParse({
      type: "cron",
      expression: "0 0 30 2 *",
      timezone: "UTC",
    }).success,
    false,
  );
  assert.equal(
    nextFireAt(
      { type: "cron", expression: "*/10 * * * * *", timezone: "UTC" },
      anchor,
      Date.parse(anchor),
    ),
    "2026-01-01T00:00:10.000Z",
  );
  assert.equal(
    nextFireAt(
      { type: "cron", expression: "0 9 * * *", timezone: "Asia/Kathmandu" },
      anchor,
      Date.parse(anchor),
    ),
    "2026-01-01T03:15:00.000Z",
  );
});

async function dataTrigger(t: import("node:test").TestContext, persistent = false) {
  const f = await fixture(t);
  await f.invoke("tools create", undefined, { tool: {
    toolID: "read_data", description: "Read fixture data",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    executablePath: process.execPath,
    argv: ["-e", "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({content:'data: '+JSON.parse(s).value})));"],
    timeoutMs: 5000,
  } });
  const agent = (await f.invoke("agents get", "reviewer")).item;
  await f.invoke("agents update", "reviewer", {
    agentVersion: agent.agentVersion,
    changes: { mode: "agentLoop", toolIDs: ["read_data"], contextMode: persistent ? "persistent" : "fresh", maxToolCalls: 1 },
  });
  await f.create("data", "coalesce");
  await f.invoke("triggers update", "data", { changes: {
    startingTool: { toolID: "read_data", arguments: { value: "original" } },
  } });
  return f;
}
async function executeQueued(f: Awaited<ReturnType<typeof fixture>>, runID: string) {
  await f.invoke("runs pause", runID);
  f.state.away = true;
  f.service.presence = { ...f.service.presence, state: "away" };
  await f.invoke("runs resume", runID);
  await until(async () => (await f.service.run(runID)).state === "completed");
}

test("starting tools validate configuration and can be cleared", async (t) => {
  const f = await dataTrigger(t);
  await assert.rejects(f.invoke("triggers update", "data", { changes: {
    startingTool: { toolID: "missing", arguments: {} },
  } }), /Starting tool/);
  await assert.rejects(f.invoke("triggers update", "data", { changes: {
    startingTool: { toolID: "read_data", arguments: { value: 1 } },
  } }), /invalid_starting_tool_arguments/);
  const agent = (await f.invoke("agents get", "reviewer")).item;
  await assert.rejects(f.invoke("agents update", "reviewer", {
    agentVersion: agent.agentVersion, changes: { toolIDs: [] },
  }), /invalid_configuration/);
  await f.invoke("triggers update", "data", { changes: { startingTool: null } });
  assert.equal((await f.invoke("triggers get", "data")).item.startingTool, null);
});

test("starting tool runs once before inference with admitted arguments and paired transcript", async (t) => {
  const f = await dataTrigger(t);
  const occurrenceID = randomUUID();
  const result = await f.invoke("triggers fire", "data", { occurrenceID });
  assert.equal((await f.service.run(result.runID)).messages.length, 2);
  await f.invoke("triggers fire", "data", { occurrenceID: randomUUID() });
  await f.invoke("triggers update", "data", { changes: {
    startingTool: { toolID: "read_data", arguments: { value: "changed" } },
  } });
  await f.restart();
  await executeQueued(f, result.runID);
  const run = await f.service.run(result.runID);
  assert.equal(f.calls.length, 1);
  const call = run.messages.flatMap(m => m.toolCalls).find(c => c.name === "read_data")!;
  assert.ok(call);
  assert.equal(run.events.filter(e => e.type === "toolStarted").length, 1);
  assert.equal(run.messages.find(m => m.toolCallID === call.callID)?.content, "data: original");
  assert.ok(f.calls[0].messages.some((m: any) => m.role === "tool" && m.content === "data: original"));
  assert.equal((await f.invoke("triggers fire", "data", { occurrenceID })).outcome, "replayed");
});

test("persistent trigger turns each run their starting tool, ordinary replies do not", async (t) => {
  const f = await dataTrigger(t, true);
  const first = await f.invoke("triggers fire", "data");
  await f.invoke("triggers update", "data", { changes: {
    startingTool: { toolID: "read_data", arguments: { value: "next" } },
  } });
  await f.invoke("triggers fire", "data");
  await executeQueued(f, first.runID);
  await until(async () => (await f.service.run(first.runID)).messages.filter(m => m.role === "tool").length === 2);
  await until(async () => (await f.service.run(first.runID)).state === "completed");
  assert.deepEqual((await f.service.run(first.runID)).messages.filter(m => m.role === "tool").map(m => m.content), ["data: original", "data: next"]);
  await f.invoke("runs reply", first.runID, { message: { messageID: randomUUID(), content: "Explain", attachments: [] } });
  await until(async () => (await f.service.run(first.runID)).state === "completed");
  assert.equal((await f.service.run(first.runID)).events.filter(e => e.type === "toolStarted").length, 2);
});

test("starting tool with an uncertain outcome is never replayed after restart", async (t) => {
  const f = await dataTrigger(t);
  const fired = await f.invoke("triggers fire", "data");
  const run = await f.service.run(fired.runID);
  await f.service["toolStep"].prepareStartingTool(run);
  const call = run.messages.at(-1)!.toolCalls[0]!;
  f.service["records"].event(run, "toolStarted", { callID: call.callID, name: call.name });
  await f.service.storage.exclusive(() => f.service["records"].save(run));
  await f.restart();
  f.state.away = true;
  f.service.presence = { ...f.service.presence, state: "away" };
  await f.invoke("runs resume", fired.runID);
  await until(async () => (await f.service.run(fired.runID)).error?.code === "tool_outcome_unknown");
  assert.equal(f.calls.length, 0);
  assert.equal((await f.service.run(fired.runID)).events.filter(e => e.type === "toolStarted").length, 1);
});


test("starting tool failures become model-visible evidence and dry runs execute nothing", async (t) => {
  const f = await dataTrigger(t);
  const preview = await f.invoke("triggers fire", "data", {}, { dryRun: true });
  assert.equal(preview.changed, false);
  assert.equal(f.service.storage.summaries.size, 0);
  await f.invoke("tools update", "read_data", { changes: {
    argv: ["-e", "process.exit(1)"],
  } });
  const fired = await f.invoke("triggers fire", "data");
  await executeQueued(f, fired.runID);
  const result = f.calls[0].messages.find((m: any) => m.role === "tool");
  assert.equal(JSON.parse(result.content).ok, false);
  assert.equal((await f.service.run(fired.runID)).events.filter(e => e.type === "toolStarted").length, 1);
});
