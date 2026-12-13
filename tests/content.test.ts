import { expect, test } from "bun:test";
import { Effect, type Update } from "telly";
import { FakeBotApiReply } from "telly/testing";

import type { Fetch } from "../src/app/http.ts";
import { commandUpdate, fixture, openRouterText, testConfig } from "./harness.ts";

test("tldr returns a cached YouTube summary as a rich message without providers", async () => {
  let providerCalls = 0;
  const send: Fetch = async () => {
    providerCalls += 1;
    return new Response("{}");
  };
  const config = {
    ...testConfig({ openrouterApiKey: "openrouter-test" }),
    admins: new Set<string>(),
  };
  const { app, bot, database, fake } = await fixture(send, [
    FakeBotApiReply.ok(true),
    FakeBotApiReply.ok(true),
  ], config);
  await Effect.runPromise(database.batch([
    { sql: "INSERT INTO command_whitelist (command, whitelist_type, whitelist_id) VALUES ('tldr', 'chat', -1007)" },
    { sql: "INSERT INTO tldw (video_id, summary, user_id) VALUES (?, ?, ?)", args: ["abc123", "- Cached answer", 1] },
  ]));
  const base = commandUpdate("/tldr https://youtu.be/abc123", 1_001);
  if (base.message === undefined) throw new Error("Expected command message");
  const update: Update = {
    ...base,
    message: {
      ...base.message,
      entities: [
        { length: 5, offset: 0, type: "bot_command" },
        { length: 25, offset: 6, type: "url" },
      ],
    },
  };

  try {
    await app.run(bot.handler(update));
  } finally {
    await app.close();
    database.close();
  }

  expect(providerCalls).toBe(0);
  expect(fake.requests.at(-1)).toMatchObject({
    method: "sendRichMessage",
    params: { rich_message: { markdown: "- Cached answer" } },
  });
});

test("tldr fetches and caches a fresh YouTube transcript summary", async () => {
  const send: Fetch = async (input) => String(input).includes("youtube-transcribe")
    ? new Response(JSON.stringify({ transcripts: [{ transcript: "A detailed camera review." }] }))
    : openRouterText("- The camera is compact.\n- Stabilization is excellent.");
  const config = {
    ...testConfig({ nanoGptApiKey: "nano-test", openrouterApiKey: "openrouter-test" }),
    admins: new Set<string>(),
  };
  const { app, bot, database, fake } = await fixture(send, [], config);
  await Effect.runPromise(database.execute(
    "INSERT INTO command_whitelist (command, whitelist_type, whitelist_id) VALUES ('tldr', 'chat', ?)",
    [-1007],
  ));
  const base = commandUpdate("/tldr https://youtu.be/fresh123", 1_002);
  if (base.message === undefined) throw new Error("Expected command message");
  const update: Update = {
    ...base,
    message: {
      ...base.message,
      entities: [
        { length: 5, offset: 0, type: "bot_command" },
        { length: 25, offset: 6, type: "url" },
      ],
    },
  };

  try {
    await app.run(bot.handler(update));
  } finally {
    await app.close();
  }
  const cached = await Effect.runPromise(database.one(
    "SELECT summary, user_id FROM tldw WHERE video_id = ?",
    ["fresh123"],
  ));
  database.close();

  expect(cached).toMatchObject({
    summary: "- The camera is compact.\n- Stabilization is excellent.",
    user_id: 1,
  });
  const reply = fake.requests.find((request) => request.method === "sendRichMessage");
  expect(reply?.params).toMatchObject({
    rich_message: {
      markdown: expect.stringContaining("Stabilization is excellent"),
    },
  });
});

function silentWav(): Uint8Array {
  const sampleCount = 1_600;
  const bytes = new Uint8Array(44 + sampleCount * 2);
  const view = new DataView(bytes.buffer);
  const label = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) bytes[offset + index] = value.charCodeAt(index);
  };
  label(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  label(8, "WAVE");
  label(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, sampleCount * 2, true);
  return bytes;
}

test.each(["convert", "instructions", "unavailable", "rejected"])("tr voice reply: %s", async (scenario) => {
  const models: string[] = [];
  const source = scenario === "convert" ? silentWav() : Buffer.from("OggS-test");
  const send: Fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (String(input).endsWith("/chat/completions")) {
      expect(JSON.stringify(body.messages)).toContain("Summarize");
      expect(JSON.stringify(body.messages)).toContain("camera recommendation");
      return openRouterText("Summary: camera advice");
    }
    expect(String(input)).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    models.push(body.model);
    const audio = Buffer.from(body.input_audio.data, "base64");
    expect(body.input_audio.format).toBe(scenario === "convert" ? "wav" : "ogg");
    if (scenario === "convert") expect(audio.subarray(0, 4).toString()).toBe("RIFF");
    else expect(audio).toEqual(Buffer.from(source));
    if (scenario === "unavailable" && models.length === 1) return Response.json({}, { status: 404 });
    if (scenario === "rejected") return Response.json({ error: "private data" }, { status: 400 });
    return Response.json({ text: "The speaker asks for a camera recommendation." });
  };
  const config = {
    ...testConfig({ openrouterApiKey: "openrouter-test" }),
    admins: new Set<string>(),
  };
  const { app, bot, database, fake } = await fixture(send, [
    FakeBotApiReply.ok(true),
    FakeBotApiReply.ok(true),
    FakeBotApiReply.ok({
      file_id: "voice-file",
      file_path: "voice/source.ogg",
      file_size: source.length,
      file_unique_id: "voice-unique",
    }),
    FakeBotApiReply.file(source),
  ], config);
  await Effect.runPromise(database.execute(
    "INSERT INTO command_whitelist (command, whitelist_type, whitelist_id) VALUES ('tr', 'chat', ?)",
    [-1007],
  ));
  const base = commandUpdate(scenario === "instructions" ? "/tr Summarize" : "/tr", 1_003);
  if (base.message === undefined) throw new Error("Expected command message");
  const update: Update = {
    ...base,
    message: {
      ...base.message,
      replyToMessage: {
        chat: base.message.chat,
        date: base.message.date - 1,
        messageId: 1_002,
        voice: {
          duration: 1,
          fileId: "voice-file",
          fileSize: source.length,
          fileUniqueId: "voice-unique",
          mimeType: "audio/ogg",
        },
      },
    },
  };

  try {
    await app.run(bot.handler(update));
    const stats = await Effect.runPromise(database.one("SELECT status, error_message FROM command_stats WHERE command = 'tr'"));
    expect(models).toEqual(scenario === "unavailable"
      ? ["microsoft/mai-transcribe-2.5", "openai/whisper-large-v3-turbo"] : ["microsoft/mai-transcribe-2.5"]);
    if (scenario === "rejected") {
      expect(stats?.["status"]).toBe("failed");
      expect(stats?.["error_message"]).toContain("HTTP 400");
      expect(stats?.["error_message"]).not.toContain("private data");
      expect(JSON.stringify(fake.requests)).toContain("Transcription failed");
      return;
    }
    expect(stats?.["status"]).toBe("completed");
  } finally {
    await app.close();
    database.close();
  }

  const reply = fake.requests.find((request) => request.method === "sendRichMessage");
  expect(reply?.params).toMatchObject({
    rich_message: {
      markdown: expect.stringContaining(scenario === "instructions" ? "Summary: camera advice" : "camera recommendation"),
    },
  });
});
