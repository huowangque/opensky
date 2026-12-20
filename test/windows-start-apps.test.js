const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { validate } = require("../app/commands");
const { createOpen } = require("../app/headless/open");
const {
  listStartApps,
  resolveInstalledApp,
  openInstalledApp,
} = require("../app/windows-apps");

const raw = [
  { Name: "豆包", AppID: "Doubao.ChatApp" },
  { Name: "豆包浏览器", AppID: "Doubao.BrowserApp" },
  { Name: "画图", AppID: "Microsoft.Paint_8wekyb3d8bbwe!App" },
  {
    Name: "画图 3D",
    AppID: "Microsoft.MSPaint_8wekyb3d8bbwe!Microsoft.MSPaint",
  },
  {
    Name: "微信",
    AppID:
      "{6D809377-6AF0-444B-8957-A3773F02200E}\\Tencent\\Weixin\\Weixin.exe",
  },
  { Name: "Muse", AppID: "Facebook.Muse_8xx8rvfyw5nnt!App" },
  { Name: "Visual Studio", AppID: "VisualStudio" },
  { Name: "测试工具", AppID: "Vendor.Tool!App" },
  { Name: "测试工具箱", AppID: "Vendor.Tools!App" },
  { Name: "哔哩哔哩官网", AppID: "https://www.bilibili.com/" },
  { Name: "说明文档", AppID: "C:\\Docs\\Readme.txt" },
  { Name: "卸载微信", AppID: "C:\\Apps\\Weixin\\uninstall.exe" },
  { Name: "", AppID: "Empty.Name" },
];

test("Windows lists Start-menu programs without documents, sites or uninstallers", async () => {
  let invocation;
  const entries = await listStartApps({
    refresh: true,
    exec: async (file, args, options) => {
      invocation = { file, args, options };
      return { stdout: "\uFEFF" + JSON.stringify(raw) };
    },
  });
  assert.deepEqual(
    entries.map((entry) => entry.Name),
    [
      "豆包",
      "豆包浏览器",
      "画图",
      "画图 3D",
      "微信",
      "Muse",
      "Visual Studio",
      "测试工具",
      "测试工具箱",
    ],
  );
  assert.match(invocation.file, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(invocation.options.windowsHide, true);
  assert.match(invocation.args.at(-1), /Get-StartApps/);
});

test("Windows Start-menu lookup reports no private command details", async () => {
  await assert.rejects(
    listStartApps({
      refresh: true,
      exec: async () => {
        throw Error("C:\\Users\\private\\profile");
      },
    }),
    { message: "Could not read the Windows Start-menu apps." },
  );
});

test("Windows resolves exact names, localized aliases and unique fragments", async () => {
  const entries = await listStartApps({
    refresh: true,
    exec: async () => ({ stdout: JSON.stringify(raw) }),
  });
  for (const [query, expected] of [
    ["Muse", "Muse"],
    ["muse", "Muse"],
    ["豆包", "豆包"],
    ["doubao", "豆包"],
    ["paint", "画图"],
    ["wechat", "微信"],
    ["weixin", "微信"],
    ["faceb", "Muse"],
    ["Studio", "Visual Studio"],
  ]) {
    const entry = await resolveInstalledApp(query, {
      list: async () => entries,
    });
    assert.equal(entry.Name, expected, query);
  }
});

test("Windows rejects ambiguous, missing and unsafe Start-menu names", async () => {
  const entries = await listStartApps({
    refresh: true,
    exec: async () => ({ stdout: JSON.stringify(raw) }),
  });
  const list = async () => entries;
  await assert.rejects(
    resolveInstalledApp("测试", { list }),
    /ambiguous: 测试工具, 测试工具箱/,
  );
  for (const query of [
    "Missing program",
    "哔哩哔哩官网",
    "说明文档",
    "卸载微信",
    "Muse /c calc",
    "Muse and type hello",
  ])
    await assert.rejects(
      resolveInstalledApp(query, { list }),
      /No installed Start-menu app/,
      query,
    );
});

test("Windows model actions accept installed names but reject paths and URIs", () => {
  for (const [input, canonical] of [
    ["Muse", "muse"],
    ["WeChat", "wechat"],
    ["画图", "画图"],
    ["Visual Studio", "visual studio"],
  ]) {
    const [step] = validate([{ action: "open", text: input }], "win32");
    assert.equal(step.text, canonical);
  }
  for (const platform of ["darwin", "linux"])
    assert.throws(
      () => validate([{ action: "open", text: "Muse" }], platform),
      /Unsupported app/,
    );
  for (const text of [
    "C:\\Apps\\Muse.exe",
    "../Muse",
    "https://example.org",
    "Muse /c calc",
    "whatsapp:",
    "__proto__",
    "constructor",
    "a\nb",
    "x".repeat(101),
  ])
    assert.throws(
      () => validate([{ action: "open", text }], "win32"),
      /Unsupported app|Invalid app name|Invalid text/,
      text,
    );
});

function launcher(file, args, check) {
  return (actual, argv, options) => {
    if (check) check(actual, argv, options);
    assert.equal(actual, file);
    assert.deepEqual(argv, args);
    assert.equal(options.detached, true);
    assert.equal(options.stdio, "ignore");
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
}

test("Windows launches the resolved Start-menu identifier through Explorer only", async () => {
  const entries = await listStartApps({
    refresh: true,
    exec: async () => ({ stdout: JSON.stringify(raw) }),
  });
  const explorer = "C:\\Windows\\explorer.exe";
  await openInstalledApp("Muse", {
    list: async () => entries,
    env: { SystemRoot: "C:\\Windows" },
    run: launcher(explorer, [
      "shell:AppsFolder\\Facebook.Muse_8xx8rvfyw5nnt!App",
    ]),
  });
  await assert.rejects(
    openInstalledApp("missing", {
      list: async () => entries,
      run: assert.fail,
    }),
    /No installed Start-menu app/,
  );
});

test("Windows launcher errors omit the resolved path or identifier", async () => {
  const entries = [{ Name: "Muse", AppID: "Facebook.Muse_8xx8rvfyw5nnt!App" }];
  await assert.rejects(
    openInstalledApp("Muse", {
      list: async () => entries,
      env: { SystemRoot: "C:\\Windows" },
      run() {
        const child = new EventEmitter();
        queueMicrotask(() =>
          child.emit("error", Error("spawn C:\\private\\explorer.exe failed")),
        );
        return child;
      },
    }),
    { message: "Could not open Muse." },
  );
});

test("headless Windows commands use the generic installed-app launcher", async () => {
  let opened;
  const open = createOpen({
    platform: "win32",
    driver: {},
    openApp: assert.fail,
    openOther: async (name) => {
      opened = name;
    },
  });
  await open("muse");
  assert.equal(opened, "muse");
});
