const test = require("node:test");
const assert = require("node:assert/strict");
const {
  speechSettings,
  saveSpeechConfig,
  stripSenseVoiceTags,
  transcribeCloud,
} = require("../app/cloud-speech");
const {
  ready,
  transcribe,
  useCloudSpeech,
  isCloudSpeechActive,
} = require("../app/local-services");
const { Speech } = require("../app/speech");

const wav = "data:audio/wav;base64,UklGRg==";
const storage = (available = true, backend = "os") => ({
  isEncryptionAvailable: () => available,
  getSelectedStorageBackend: () => backend,
  encryptString: (text) => Buffer.from("enc:" + text, "utf8"),
  decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
});

test("saveSpeechConfig validates inputs, encrypts keys and never exposes secrets", () => {
  const safe = storage();
  const base = { autoListen: true, speechProvider: "local" };
  const saved = saveSpeechConfig(
    base,
    {
      provider: "siliconflow",
      model: "FunAudioLLM/SenseVoiceSmall",
      key: "sk-test-secret",
    },
    safe,
    {},
  );
  assert.equal(saved.speechProvider, "siliconflow");
  assert.equal(saved.autoListen, false);
  const view = speechSettings(saved, {});
  assert.equal(view.provider, "siliconflow");
  assert.equal(view.model, "FunAudioLLM/SenseVoiceSmall");
  assert.equal(view.saved, true);
  assert.equal(view.env, null);
  assert.doesNotMatch(JSON.stringify(view), /sk-test-secret|enc:/);

  const custom = saveSpeechConfig(
    saved,
    {
      provider: "custom",
      baseUrl: "https://stt.example.com/v1/",
      model: "whisper-1",
      key: "sk-custom-key",
    },
    safe,
    {},
  );
  assert.equal(custom.speechBaseUrl, "https://stt.example.com/v1");
  const moved = saveSpeechConfig(
    custom,
    {
      provider: "custom",
      baseUrl: "https://other.example.com/v1",
      model: "whisper-1",
    },
    safe,
    {},
  );
  assert.equal(moved.speechSecret, undefined);

  const back = saveSpeechConfig(custom, { provider: "local" }, safe, {});
  assert.equal(back.speechProvider, "local");
  assert.throws(
    () =>
      saveSpeechConfig(
        {},
        { provider: "groq", model: "whisper-large-v3-turbo", key: "sk-a" },
        storage(false),
        {},
      ),
    /key store/i,
  );
  assert.throws(
    () =>
      saveSpeechConfig(
        {},
        {
          provider: "custom",
          baseUrl: "http://example.com/v1",
          model: "whisper-1",
          key: "sk-a",
        },
        safe,
        {},
      ),
    /https:\/\//i,
  );
});

test("stripSenseVoiceTags cleans inline emotion, language and event tokens", () => {
  assert.equal(
    stripSenseVoiceTags("<|HAPPY|><|zh|><|Speech|>打开豆包。<|applause|>"),
    "打开豆包。",
  );
  assert.equal(stripSenseVoiceTags("<|BGM|><|zh|>"), "");
});

test("transcribeCloud posts OpenAI-compatible audio/transcriptions without redirects", async () => {
  const safe = storage();
  const sf = saveSpeechConfig(
    {},
    {
      provider: "siliconflow",
      model: "FunAudioLLM/SenseVoiceSmall",
      key: "sk-sf-key",
    },
    safe,
    {},
  );
  const sfText = await transcribeCloud(
    wav,
    sf,
    safe,
    async (url, init) => {
      assert.equal(url, "https://api.siliconflow.cn/v1/audio/transcriptions");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer sk-sf-key");
      assert.equal(init.body.get("model"), "FunAudioLLM/SenseVoiceSmall");
      assert.equal(init.body.has("language"), false);
      assert.equal(init.body.get("file").type, "audio/wav");
      return {
        ok: true,
        json: async () => ({ text: "<|zh|><|NEUTRAL|>打开开题报告。" }),
      };
    },
    new AbortController().signal,
    "zh-Hans",
    null,
    {},
  );
  assert.equal(sfText, "打开开题报告");

  const groq = saveSpeechConfig(
    {},
    {
      provider: "groq",
      model: "whisper-large-v3-turbo",
      key: "gsk-secret",
    },
    safe,
    {},
  );
  const groqText = await transcribeCloud(
    wav,
    groq,
    safe,
    async (url, init) => {
      assert.equal(url, "https://api.groq.com/openai/v1/audio/transcriptions");
      assert.equal(init.body.get("language"), "zh");
      return { ok: true, json: async () => ({ text: "打开记事本。" }) };
    },
    new AbortController().signal,
    "zh-Hans",
    null,
    {},
  );
  assert.equal(groqText, "打开记事本");

  await assert.rejects(
    transcribeCloud(
      wav,
      groq,
      safe,
      async () => ({ ok: false, status: 429 }),
      new AbortController().signal,
      "zh-Hans",
      null,
      {},
    ),
    /Groq rate limit reached/,
  );
});

test("cloud speech routes command audio only and leaves localOnly calls local", async (t) => {
  const calls = [];
  t.after(() => useCloudSpeech(null));
  useCloudSpeech({
    active: () => true,
    ready: async () => calls.push("cloud-ready"),
    transcribe: async () => {
      calls.push("cloud-tx");
      return "打开微信";
    },
  });
  assert.equal(isCloudSpeechActive(), true);
  await ready("whisper", async () => assert.fail("hit local server"));
  assert.equal(
    await transcribe(
      wav,
      async () => assert.fail("hit local server"),
      new AbortController().signal,
      "zh-Hans",
    ),
    "打开微信",
  );
  const localResult = await transcribe(
    wav,
    async () => {
      calls.push("local-tx");
      return { ok: true, json: async () => ({ text: "允许。" }) };
    },
    new AbortController().signal,
    "zh-Hans",
    null,
    { localOnly: true },
  );
  assert.equal(localResult, "允许");
  assert.deepEqual(calls, ["cloud-ready", "cloud-tx", "local-tx"]);
});

test("non-speculative cloud transcription sends one clip at end of speech", async () => {
  let requests = 0;
  let partials = 0;
  let submitted = 0;
  const speech = new Speech(
    () => {},
    () => {
      submitted++;
    },
    undefined,
    16000,
  );
  speech.useLocalTranscription(
    async () => {
      requests++;
      return "打开豆包";
    },
    () => {
      partials++;
    },
    () => true,
    { speculative: false },
  );
  const loud = Buffer.alloc(640);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(2000, i);
  const quiet = Buffer.alloc(640);
  for (let i = 0; i < 20; i++) speech.push(loud);
  for (let i = 0; i < 59; i++) speech.push(quiet);
  assert.equal(requests, 0);
  assert.equal(partials, 0);
  assert.equal(submitted, 0);
  speech.push(quiet);
  assert.equal(submitted, 1);
});
