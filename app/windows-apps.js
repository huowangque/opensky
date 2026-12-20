const { execFile, spawn } = require("node:child_process");
const { once } = require("node:events");
const { statSync, realpathSync } = require("node:fs");
const { win32: path } = require("node:path");
const { promisify } = require("node:util");

const office = (exe) => [
  "Microsoft Office/root/Office16/" + exe,
  "Microsoft Office/Office16/" + exe,
];
const chrome = "Google/Chrome/Application/chrome.exe";
const apps = {
  chrome: { label: "Google Chrome", paths: [chrome], user: chrome },
  edge: {
    label: "Microsoft Edge",
    paths: ["Microsoft/Edge/Application/msedge.exe"],
  },
  word: { label: "Word", paths: office("WINWORD.EXE") },
  excel: { label: "Excel", paths: office("EXCEL.EXE") },
  vscode: {
    label: "VS Code",
    paths: ["Microsoft VS Code/Code.exe"],
    user: "Programs/Microsoft VS Code/Code.exe",
  },
  whatsapp: {
    label: "WhatsApp",
    id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App",
  },
  teams: { label: "Teams", id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
};
const windowsApps = Object.freeze(Object.keys(apps));

// Start-menu display names follow Windows language. Each alias lists the
// names or executable words used by the common localized registrations.
const startAliases = {
  wechat: ["WeChat", "Weixin", "微信"],
  weixin: ["Weixin", "微信"],
  wecom: ["WeCom", "WXWork", "企业微信"],
  doubao: ["Doubao", "豆包"],
  paint: ["Paint", "画图"],
  cmd: ["Command Prompt", "命令提示符", "cmd.exe"],
  "command prompt": ["Command Prompt", "命令提示符", "cmd.exe"],
  "task manager": ["Task Manager", "任务管理器"],
  "control panel": ["Control Panel", "控制面板"],
  "media player": ["Media Player", "媒体播放器"],
  clock: ["Clock", "时钟"],
  photos: ["Photos", "照片"],
  "snipping tool": ["Snipping Tool", "截图工具"],
  "sticky notes": ["Sticky Notes", "便笺"],
};
const ignoredStartApp = (entry) =>
  /^(?:uninstall\b|卸载|deactivate\b|remove\b)/i.test(entry.Name) ||
  /^(?:https?:|mailto:)/i.test(entry.AppID) ||
  /\.(?:url|txt|html?|chm|pdf|msi|md)$/i.test(entry.AppID);
const foldAppName = (value) =>
  String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\.exe$/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

let startCache;
async function listStartApps({
  refresh = false,
  env = process.env,
  exec = promisify(execFile),
} = {}) {
  if (!refresh && startCache) return startCache;
  const shell = path.join(
    env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script =
    "[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);" +
    "Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress";
  try {
    const { stdout } = await exec(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      },
    );
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    startCache = (Array.isArray(parsed) ? parsed : [parsed])
      .filter(
        (entry) =>
          entry &&
          typeof entry.Name === "string" &&
          typeof entry.AppID === "string",
      )
      .map((entry) => ({
        Name: entry.Name.trim(),
        AppID: entry.AppID.trim(),
      }))
      .filter((entry) => entry.Name && entry.AppID && !ignoredStartApp(entry));
    return startCache;
  } catch (cause) {
    throw new Error("Could not read the Windows Start-menu apps.", { cause });
  }
}

async function resolveInstalledApp(name, { list = listStartApps } = {}) {
  const raw = String(name).normalize("NFKC").trim();
  if (!raw || raw.length > 100 || /[\r\n\0]/.test(raw))
    throw Error("Invalid app name");
  const key = foldAppName(raw);
  const terms = (Object.hasOwn(startAliases, key) ? startAliases[key] : [raw])
    .map(foldAppName)
    .filter(Boolean);
  const entries = await list();
  const exact = entries.find((entry) =>
    terms.includes(foldAppName(entry.Name)),
  );
  if (exact) return exact;
  const partial = entries.filter((entry) => {
    const haystack = foldAppName(entry.Name + " " + entry.AppID);
    return terms.some((term) => haystack.includes(term));
  });
  const unique = [
    ...new Map(partial.map((entry) => [entry.AppID, entry])).values(),
  ];
  if (unique.length === 1) return unique[0];
  if (!unique.length)
    throw Error('No installed Start-menu app matches "' + raw + '".');
  throw Error(
    'App name "' +
      raw +
      '" is ambiguous: ' +
      unique
        .slice(0, 5)
        .map((entry) => entry.Name)
        .join(", ") +
      ". Use a more specific name.",
  );
}

// Explorer resolves only an identifier returned by Get-StartApps. The query
// never enters a shell, and no arguments are appended to the launched app.
async function openInstalledApp(
  name,
  { list = listStartApps, env = process.env, run = spawn } = {},
) {
  const entry = await resolveInstalledApp(name, { list });
  const explorer = path.join(env.SystemRoot || "C:\\Windows", "explorer.exe");
  try {
    const child = run(explorer, ["shell:AppsFolder\\" + entry.AppID], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
  } catch (cause) {
    throw new Error("Could not open " + entry.Name + ".", { cause });
  }
}

function isFile(file) {
  try {
    // Do not follow an install directory or executable redirected elsewhere.
    return (
      statSync(file).isFile() &&
      realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    return false;
  }
}

let getPackages;
function registered(family) {
  // A size query checks registration for this user without listing their apps.
  getPackages ??= require("koffi")
    .load("kernel32.dll")
    .func(
      "int GetPackagesByPackageFamily(const char16_t *, void *, void *, void *, void *)",
    );
  const count = Buffer.alloc(4);
  const result = getPackages(family, count, null, Buffer.alloc(4), null);
  return result === 122 && count.readUInt32LE() > 0; // ERROR_INSUFFICIENT_BUFFER
}

// No PATH search. Only fixed locations or an exact packaged app ID can launch.
async function openWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
  } = {},
) {
  if (!windowsApps.includes(name)) throw Error("Unsupported app");
  const app = apps[name];
  const candidates = [];
  const add = (root, relative) => {
    if (/^[a-z]:[\\/]/i.test(root) && !root.split(/[\\/]/).includes(".."))
      candidates.push(path.join(root, relative));
  };
  const args = [];
  if (app.id) {
    try {
      if (installed(app.id.split("!")[0])) add(env.SystemRoot, "explorer.exe");
    } catch {
      throw Error("Could not check whether " + app.label + " is installed.");
    }
    args.push("shell:AppsFolder\\" + app.id);
  } else {
    for (const root of new Set([
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]))
      for (const relative of app.paths) add(root, relative);
    if (app.user) add(env.LOCALAPPDATA, app.user);
  }
  const file = candidates.find(exists);
  if (!file)
    throw Error(
      app.label + " was not found in a standard Windows installation.",
    );
  try {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
    // Store apps use Explorer to launch. It isn't the app that should get input.
    if (!app.id) return path.basename(file);
  } catch {
    // A spawn error can contain the user's full installation path.
    throw Error("Could not open " + app.label + ".");
  }
}

module.exports = {
  windowsApps,
  openWindowsApp,
  listStartApps,
  resolveInstalledApp,
  openInstalledApp,
};
