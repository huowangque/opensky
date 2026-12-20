const { whisperLanguage } = require("./languages");
const { normalizeBaseUrl } = require("./gateway-url");
const { translate } = require("./i18n");

const speechTimeout = 30000;
const speechProviders = {
  local: { label: "This computer", env: null, baseUrl: "", model: "" },
  siliconflow: {
    label: "SiliconFlow",
    env: "SILICONFLOW_API_KEY",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/SenseVoiceSmall",
  },
  groq: {
    label: "Groq",
    env: "GROQ_API_KEY",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
  },
  custom: {
    label: "Custom speech API",
    env: "OPENSKY_STT_API_KEY",
    baseUrl: "",
    model: "",
  },
};

const validSpeechModel = (model) =>
  typeof model === "string" &&
  !!model.trim() &&
  /^[^\p{Cc}]{1,160}$/u.test(model.trim());

function speechProvider(config) {
  return Object.hasOwn(speechProviders, config?.speechProvider)
    ? config.speechProvider
    : "local";
}

function customSpeechEnvRoot(env = process.env) {
  if (!env.OPENSKY_STT_API_KEY || !env.OPENSKY_STT_BASE_URL) return "";
  try {
    return normalizeBaseUrl(env.OPENSKY_STT_BASE_URL);
  } catch {
    return "";
  }
}

function activeSpeechEnv(id, config, env = process.env) {
  const preset = speechProviders[id];
  if (!preset?.env) return null;
  if (
    id === "custom" &&
    (!config.speechBaseUrl || config.speechBaseUrl !== customSpeechEnvRoot(env))
  )
    return null;
  return env[preset.env] ? preset.env : null;
}

function speechRoot(id, config) {
  if (id === "local") return "";
  if (id !== "custom") return speechProviders[id].baseUrl;
  return config.speechBaseUrl ? normalizeBaseUrl(config.speechBaseUrl) : "";
}

function speechModel(id, config) {
  if (id === "local") return "";
  return validSpeechModel(config.speechModel)
    ? config.speechModel.trim()
    : speechProviders[id].model;
}

function speechSettings(config = {}, env = process.env) {
  const id = speechProvider(config);
  const preset = speechProviders[id];
  return {
    provider: id,
    label: preset.label,
    model: speechModel(id, config),
    baseUrl: id === "custom" ? config.speechBaseUrl || "" : preset.baseUrl,
    saved: id !== "local" && Boolean(config.speechSecret),
    env: id === "local" ? null : activeSpeechEnv(id, config, env),
  };
}

function readSpeechKey(config, storage, env = process.env) {
  const id = speechProvider(config);
  if (id === "local") return "";
  const variable = activeSpeechEnv(id, config, env);
  if (variable) return env[variable];
  if (!config.speechSecret) return "";
  try {
    const secret = storage.decryptString(
      Buffer.from(config.speechSecret, "base64"),
    );
    const prefix = id + "\n" + speechRoot(id, config) + "\n";
    return secret.startsWith(prefix) ? secret.slice(prefix.length) : "";
  } catch {
    return "";
  }
}

function saveSpeechConfig(config = {}, prefs = {}, storage, env = process.env) {
  const id = Object.hasOwn(speechProviders, prefs.provider)
    ? prefs.provider
    : null;
  if (!id) throw Error("Unknown speech service.");
  const next = { ...config, speechProvider: id };
  if (id === "local") {
    delete next.speechBaseUrl;
    delete next.speechModel;
    if (prefs.remove) delete next.speechSecret;
    if (config.speechProvider !== "local") next.autoListen = false;
    return next;
  }
  const root =
    id === "custom"
      ? normalizeBaseUrl(prefs.baseUrl)
      : speechProviders[id].baseUrl;
  const model =
    typeof prefs.model === "string" && prefs.model.trim()
      ? prefs.model.trim()
      : speechProviders[id].model;
  if (!validSpeechModel(model)) throw Error("Enter a speech model name.");
  const changed =
    config.speechProvider !== id ||
    (id === "custom" && config.speechBaseUrl !== root);
  next.speechBaseUrl = id === "custom" ? root : "";
  next.speechModel = model;
  if (changed) {
    delete next.speechSecret;
    next.autoListen = false;
  }
  if (prefs.remove) delete next.speechSecret;
  const key = typeof prefs.key === "string" ? prefs.key.trim() : "";
  if (key) {
    if (activeSpeechEnv(id, next, env))
      throw Error("The environment key is active.");
    if (/[\r\n]/.test(key)) throw Error("Invalid speech API key.");
    if (
      !storage?.isEncryptionAvailable() ||
      (typeof storage.getSelectedStorageBackend === "function" &&
        storage.getSelectedStorageBackend() === "basic_text")
    )
      throw Error("Unlock the system key store before saving a speech key.");
    next.speechSecret = storage
      .encryptString(id + "\n" + root + "\n" + key)
      .toString("base64");
  }
  return next;
}

function stripSenseVoiceTags(text) {
  return String(text ?? "")
    .replace(/<\|[A-Za-z0-9_ -]+\|>/g, "")
    .trim();
}

function speechReady(config, storage, env = process.env) {
  const id = speechProvider(config);
  if (id === "local") return false;
  if (!speechRoot(id, config) || !speechModel(id, config))
    throw Error("Configure the speech service in Settings first.");
  if (!readSpeechKey(config, storage, env))
    throw Error(
      "Add an API key for " +
        speechProviders[id].label +
        " in Settings → Voice.",
    );
  return true;
}

async function transcribeCloud(
  wav,
  config,
  storage,
  request = fetch,
  signal,
  language,
  tr,
  env = process.env,
) {
  const id = speechProvider(config);
  if (id === "local") throw Error("Cloud speech is not enabled.");
  speechReady(config, storage, env);
  const label = speechProviders[id].label;
  const root = speechRoot(id, config);
  const model = speechModel(id, config);
  const key = readSpeechKey(config, storage, env);
  const form = new FormData();
  form.append(
    "file",
    new Blob([Buffer.from(wav.split(",")[1], "base64")], { type: "audio/wav" }),
    "command.wav",
  );
  form.append("model", model);
  const token = whisperLanguage(language);
  // SiliconFlow SenseVoiceSmall auto-detects CN/EN and rejects unexpected extras.
  if (id !== "siliconflow" && token && token !== "auto")
    form.append("language", token);
  const requestSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(speechTimeout),
  ]);
  const res = await request(root + "/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key },
    body: form,
    redirect: "error",
    signal: requestSignal,
  }).catch((error) => {
    if (signal?.aborted) throw error;
    if (error?.name === "TimeoutError") {
      const text = "{service} speech timed out. Try again.";
      throw Error(
        tr
          ? tr(text, { service: label })
          : translate("en", text, { service: label }),
        { cause: error },
      );
    }
    throw Error(label + " speech request failed. Check your network.");
  });
  if (!res.ok)
    throw Error(
      {
        401: "Check your " + label + " API key.",
        402: label + " needs more credits.",
        429: label + " rate limit reached. Try again shortly.",
      }[res.status] || label + " speech returned " + res.status + ".",
    );
  const data = await res.json().catch((error) => {
    if (requestSignal.aborted || error?.name === "TimeoutError") throw error;
    throw Error(label + " speech returned an invalid response.");
  });
  if (typeof data?.text !== "string")
    throw Error("Missing transcript from " + label + ".");
  return stripSenseVoiceTags(data.text)
    .replace(/[.!?。！？]+$/u, "")
    .trim();
}

module.exports = {
  speechProviders,
  speechProvider,
  speechSettings,
  readSpeechKey,
  saveSpeechConfig,
  speechReady,
  stripSenseVoiceTags,
  transcribeCloud,
};
