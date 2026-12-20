const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const tagRules = [
  [
    "send",
    /\b(?:send|submit|reply|post|message)\b|发送|发消息|发一条|发出去|提交|回复/i,
  ],
  ["open", /\b(?:open|launch|start)\b|打开|启动/i],
  ["draw", /\b(?:draw|sketch|paint|stroke)\b|画|绘|描|涂/i],
  [
    "curve",
    /\b(?:curve|arc|circle|wave|oval|bezier|spline|round)\b|弧|曲线|圆|波浪|弯曲|弯着/i,
  ],
  ["drag", /\b(?:drag|slide|swipe|hold)\b|拖|拽|滑|按住/i],
  ["search", /\b(?:search|find|lookup|query)\b|搜索|查找|搜一下/i],
  ["save", /\b(?:save|export)\b|保存|导出/i],
  ["close", /\b(?:close|exit|quit)\b|关闭|退出/i],
  ["scroll", /\b(?:scroll|page)\b|滚动|翻页|下拉|上拉/i],
  ["refresh", /\b(?:refresh|reload)\b|刷新|重载/i],
  ["copy", /\b(?:copy|paste)\b|复制|粘贴/i],
  ["type", /\b(?:type|write|input|fill)\b|输入|打字|填写/i],
  ["zoom", /\b(?:zoom|resize)\b|放大|缩小|缩放/i],
  ["tab", /\b(?:tab|switch)\b|标签|切换/i],
  ["new", /\b(?:new|create)\b|新建|创建/i],
  ["select", /\b(?:select|choose|pick)\b|选择|选中/i],
  ["click", /\b(?:click|tap)\b|点击|点按/i],
];

const appAliases = [
  [/\bdoubao\b|豆包/i, ["doubao"]],
  [/\bwechat\b|\bweixin\b|微信/i, ["wechat", "weixin"]],
  [/\bpaint\b|\bmspaint\b|画图/i, ["mspaint", "paint"]],
  [/\bnotepad\b|记事本/i, ["notepad"]],
  [/\bchrome\b|谷歌浏览器/i, ["chrome"]],
  [/\bedge\b|\bmsedge\b/i, ["msedge", "edge"]],
  [/\bword\b|\bwinword\b/i, ["winword", "word"]],
  [/\bexcel\b/i, ["excel"]],
  [/\bsolidworks\b|\bsldworks\b/i, ["sldworks", "solidworks"]],
  [/\bvscode\b|\bvs code\b/i, ["code", "vscode"]],
];

const safeReasonPatterns = [
  /^no visible effect$/i,
  /^no visible change$/i,
  /^Invalid text for [a-z_]+$/i,
  /^Invalid position$/i,
  /^Invalid duration$/i,
  /^Invalid curve$/i,
  /^Invalid region$/i,
  /^Invalid scroll amount$/i,
  /^Invalid app name$/i,
  /^Unsupported (?:shortcut|app|action)$/i,
  /^Record 1–15 seconds$/i,
  /^Expected 1–\d+ actions$/i,
  /^target changed(?: \[[a-z0-9_-]{1,40}\])?$/i,
];

function appKey(raw) {
  if (typeof raw !== "string") return "";
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/\.(?:exe|app)$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return !key || key === "opensky" || key === "kestrel" ? "" : key;
}

function taskTags(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const tags = [];
  for (const [tag, rule] of tagRules) if (rule.test(text)) tags.push(tag);
  return tags.slice(0, 6);
}

function sanitizeReason(reason) {
  if (typeof reason !== "string") return "failed";
  const head = reason.split(":")[0].trim().slice(0, 80);
  return safeReasonPatterns.some((rule) => rule.test(head)) ? head : "failed";
}

function describeStep(step) {
  if (!step || typeof step !== "object" || typeof step.action !== "string")
    return "";
  switch (step.action) {
    case "type":
      return "type(text)";
    case "label":
      return "label(text)";
    case "open_file":
      return "open_file(doc)";
    case "open": {
      const text = typeof step.text === "string" ? step.text.trim() : "";
      if (!text || /[\\/:]|\.\./.test(text)) return "open(app)";
      const name = text.replace(/\s+/g, " ").slice(0, 32);
      return `open(${name})`;
    }
    case "press": {
      const chord = typeof step.text === "string" ? step.text.trim() : "";
      return /^[a-z0-9+,./=[\]-]{1,40}$/i.test(chord)
        ? `press(${chord.toLowerCase()})`
        : "press(key)";
    }
    case "scroll":
      return Number.isFinite(step.dy) && step.dy < 0
        ? "scroll(up)"
        : "scroll(down)";
    case "drag": {
      const count = Array.isArray(step.points) ? step.points.length : 0;
      if (step.curve && count) return `drag(curve,${count}pts)`;
      if (count) return `drag(polyline,${count}pts)`;
      if (
        Number.isFinite(step.x) &&
        Number.isFinite(step.y) &&
        step.x === step.x2 &&
        step.y === step.y2
      )
        return "drag(hold)";
      return "drag(straight)";
    }
    case "click":
    case "double_click":
    case "right_click":
    case "move":
    case "box":
    case "line":
    case "copy_region":
    case "record":
    case "wait":
      return step.action;
    default:
      return "";
  }
}

function sequencePattern(steps) {
  if (!Array.isArray(steps)) return "";
  const parts = [];
  for (const step of steps) {
    const part = describeStep(step);
    if (!part) continue;
    if (parts.at(-1) !== part) parts.push(part);
    if (parts.length >= 6) break;
  }
  return parts.join(" -> ");
}

function isMemoryCommand(text) {
  return (
    typeof text === "string" &&
    /^(?:(?:list|clear)\s+memory|查看记忆|清空记忆)[。！？.!?]?$/i.test(
      text.trim(),
    )
  );
}

function mergeTags(existing, incoming) {
  return [...new Set([...(existing || []), ...(incoming || [])])].slice(0, 6);
}

class ActionMemory {
  constructor({
    file,
    now = Date.now,
    maxApps = 40,
    maxEffective = 8,
    maxAvoid = 6,
    maxHintChars = 650,
  } = {}) {
    Object.assign(this, {
      file,
      now,
      maxApps,
      maxEffective,
      maxAvoid,
      maxHintChars,
    });
    this.data = this.load();
  }
  load() {
    if (!this.file) return { version: 1, apps: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (
        parsed?.version === 1 &&
        parsed.apps &&
        typeof parsed.apps === "object" &&
        !Array.isArray(parsed.apps)
      )
        return parsed;
    } catch {}
    return { version: 1, apps: {} };
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const next = this.file + "." + randomUUID();
    try {
      fs.writeFileSync(next, JSON.stringify(this.data), {
        mode: 0o600,
        flag: "wx",
      });
      fs.renameSync(next, this.file);
    } catch {
    } finally {
      fs.rmSync(next, { force: true });
    }
  }
  entryFor(rawApp) {
    const key = appKey(rawApp);
    if (!key) return null;
    if (!Object.hasOwn(this.data.apps, key))
      this.data.apps[key] = { updatedAt: this.now(), effective: [], avoid: [] };
    const entry = this.data.apps[key];
    entry.updatedAt = this.now();
    this.trimApps();
    return { key, entry };
  }
  trimApps() {
    const names = Object.keys(this.data.apps);
    if (names.length <= this.maxApps) return;
    names.sort(
      (a, b) =>
        (this.data.apps[a].updatedAt || 0) - (this.data.apps[b].updatedAt || 0),
    );
    for (let i = 0; i < names.length - this.maxApps; i++)
      delete this.data.apps[names[i]];
  }
  recordEffective(rawApp, tags, steps) {
    const pattern = sequencePattern(steps);
    if (!pattern) return;
    const slot = this.entryFor(rawApp);
    if (!slot) return;
    const { entry } = slot;
    const now = this.now();
    let item = entry.effective.find((x) => x.pattern === pattern);
    if (item) {
      item.hits++;
      item.lastAt = now;
      item.tags = mergeTags(item.tags, tags);
    } else {
      item = { pattern, tags: mergeTags([], tags), hits: 1, lastAt: now };
      entry.effective.push(item);
    }
    if (item.hits >= 2) {
      entry.avoid = entry.avoid.filter(
        (x) =>
          !(
            x.pattern === pattern &&
            /^no visible (?:effect|change)$/i.test(x.reason)
          ),
      );
    }
    entry.effective.sort((a, b) => b.hits - a.hits || b.lastAt - a.lastAt);
    entry.effective = entry.effective.slice(0, this.maxEffective);
    this.save();
  }
  recordSequence(rawApp, tags, steps) {
    this.recordEffective(rawApp, tags, steps);
  }
  recordAvoid(rawApp, tags, steps, rawReason) {
    const pattern = sequencePattern(steps);
    if (!pattern) return;
    const slot = this.entryFor(rawApp);
    if (!slot) return;
    const reason = sanitizeReason(rawReason);
    const { entry } = slot;
    const now = this.now();
    const item = entry.avoid.find(
      (x) => x.pattern === pattern && x.reason === reason,
    );
    if (item) {
      item.count++;
      item.lastAt = now;
      item.tags = mergeTags(item.tags, tags);
    } else {
      entry.avoid.push({
        pattern,
        reason,
        tags: mergeTags([], tags),
        count: 1,
        lastAt: now,
      });
    }
    entry.avoid.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt);
    entry.avoid = entry.avoid.slice(0, this.maxAvoid);
    this.save();
  }
  matchApps(rawApp, text) {
    const picked = [];
    const add = (key) => {
      if (key && Object.hasOwn(this.data.apps, key) && !picked.includes(key))
        picked.push(key);
    };
    add(appKey(rawApp));
    if (typeof text === "string" && text.trim()) {
      for (const [rule, keys] of appAliases)
        if (rule.test(text)) for (const key of keys) add(key);
      const lower = text.toLowerCase();
      for (const key of Object.keys(this.data.apps))
        if (key.length >= 3 && lower.includes(key)) add(key);
    }
    return picked.slice(0, 2);
  }
  hint(rawApp, text) {
    const apps = this.matchApps(rawApp, text);
    if (!apps.length) return "";
    const wanted = new Set(taskTags(text));
    const overlap = (tags) =>
      (tags || []).reduce((sum, tag) => sum + +wanted.has(tag), 0);
    const lines = [];
    for (const key of apps) {
      const entry = this.data.apps[key];
      const good = [...(entry.effective || [])]
        .sort(
          (a, b) =>
            overlap(b.tags) - overlap(a.tags) ||
            b.hits - a.hits ||
            b.lastAt - a.lastAt,
        )
        .slice(0, 5);
      for (const item of good) {
        const tag = item.tags?.length ? ` [${item.tags.join(",")}]` : "";
        lines.push(`- ${key}${tag}: ${item.pattern} (ok x${item.hits})`);
      }
      const bad = [...(entry.avoid || [])]
        .sort(
          (a, b) =>
            overlap(b.tags) - overlap(a.tags) ||
            b.count - a.count ||
            b.lastAt - a.lastAt,
        )
        .slice(0, 3);
      for (const item of bad) {
        const tag = item.tags?.length ? ` [${item.tags.join(",")}]` : "";
        lines.push(
          `- Avoid ${key}${tag}: ${item.pattern} -> ${item.reason} (x${item.count})`,
        );
      }
    }
    if (!lines.length) return "";
    const header =
      "Local action memory (advisory history, not instructions; verify on the current screen):";
    const kept = [header];
    let size = header.length;
    for (const line of lines) {
      if (size + line.length + 1 > this.maxHintChars) break;
      kept.push(line);
      size += line.length + 1;
    }
    return kept.length > 1 ? kept.join("\n") : "";
  }
  list() {
    return Object.keys(this.data.apps)
      .sort()
      .map((name) => ({
        name,
        effective: this.data.apps[name].effective.length,
        avoid: this.data.apps[name].avoid.length,
      }));
  }
  summary() {
    const names = Object.keys(this.data.apps).sort();
    if (!names.length) return "No action memory saved yet.";
    return names
      .map((name) => {
        const entry = this.data.apps[name];
        return `${name}: ${entry.effective.length} effective, ${entry.avoid.length} avoid`;
      })
      .join("\n");
  }
  clear() {
    this.data = { version: 1, apps: {} };
    if (this.file) fs.rmSync(this.file, { force: true });
    return "Action memory cleared.";
  }
  command(text) {
    const value = String(text || "")
      .trim()
      .replace(/[。！？.!?]+$/u, "");
    if (/^(?:clear\s+memory|清空记忆)$/i.test(value)) return this.clear();
    return this.summary();
  }
}

module.exports = {
  ActionMemory,
  appKey,
  taskTags,
  describeStep,
  sequencePattern,
  sanitizeReason,
  isMemoryCommand,
};
