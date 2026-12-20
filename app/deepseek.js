const { WhisperGateway } = require("./vercel");
const { validModel, hasCapability } = require("./providers");

const base = "https://api.deepseek.com";
async function deepseekModels(key, request = fetch) {
  if (!key) return [];
  const response = await request(base + "/models", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (!response.ok) throw Error("DeepSeek model list unavailable.");
  const { data } = await response.json();
  return data
    .filter(
      (m) =>
        validModel("deepseek", m?.id) &&
        hasCapability(m.input_modalities, "image"),
    )
    .map(({ id }) => ({ id }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

class DeepSeek extends WhisperGateway {
  static stream = true;
  static label = "DeepSeek";
  static endpoint = base + "/chat/completions";
  // Thinking is opt-in so fast requests stay quick; chat-stream preserves
  // reasoning_content across tool-call rounds when enabled.
  options() {
    return {
      ...super.options?.(),
      thinking: { type: this.thinking ? "enabled" : "disabled" },
    };
  }
}
module.exports = { DeepSeek, deepseekModels };
