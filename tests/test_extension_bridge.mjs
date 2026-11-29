// 扩展层行为测试（v0.2.27）：用 vm + chrome API 桩直接加载 background.js，
// 验证"焦点门控真的生效"和"8765 被其它程序占用时零推送"。
// 运行：node --test tests/test_extension_bridge.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const BG = path.join(here, "..", "browser_extension", "bili-bridge-chrome", "background.js");

const DANMAKU = [];
const DATA_URL = "data:image/jpeg;base64," + "A".repeat(1200);

function makeContext({ win, tabs, statusBody, statusStatus = 200, captured }) {
  const calls = [];
  const chrome = {
    cookies: { getAll: async () => [], onChanged: { addListener() {} } },
    tabs: {
      query: async (q = {}) => {
        let list = tabs || [];
        if (q.active) list = list.filter((t) => t.active);
        if (q.windowId !== undefined) list = list.filter((t) => t.windowId === q.windowId);
        return list;
      },
      captureVisibleTab: async (windowId, opts) => {
        if (captured) { captured.windowId = windowId; captured.opts = opts; }
        return DATA_URL;
      },
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} },
      create: async () => ({ id: 9 }),
      update: async () => ({}),
    },
    windows: {
      // 真实 Chrome 两种签名：传 callback 时返回 undefined（无焦点窗口走 lastError 分支），
      // 不传 callback 时返回 Promise（background.foregroundTab 用这种）。
      getLastFocused: (opts, cb) => {
        if (typeof cb === "function") {
          setTimeout(() => cb(win instanceof Error ? undefined : win), 0);
          return undefined;
        }
        return win instanceof Error ? Promise.reject(win) : Promise.resolve(win);
      },
      onFocusChanged: { addListener() {} },
    },
    scripting: {
      executeScript: async () => [{ result: { kind: "video", title: "t", uname: "u", danmaku: DANMAKU } }],
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    runtime: {
      onMessage: { addListener() {} },
      onInstalled: { addListener() {} },
      getContexts: async () => [],
      sendMessage: async () => ({}),
      getURL: (p) => "chrome-extension://test/" + p,
    },
    storage: {
      local: {
        get: (arg) => {
          if (typeof arg === "string") return Promise.resolve({ audio_capture_enabled: false });
          return Promise.resolve({});
        },
        set: async () => {},
      },
    },
    offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
    tabCapture: { getMediaStreamId: async () => "stream" },
    commands: { onCommand: { addListener() {} } },
  };

  const fetchStub = async (url, opts = {}) => {
    calls.push({ url: String(url), method: (opts && opts.method) || "GET", body: opts && opts.body });
    const isStatus = String(url).includes("/api/extension-status");
    const body = isStatus ? statusBody : JSON.stringify({ ok: true });
    return new Response(body, {
      status: isStatus ? statusStatus : 200,
      headers: { "content-type": isStatus && statusBody.trim().startsWith("<") ? "text/html" : "application/json" },
    });
  };

  const sandbox = { chrome, fetch: fetchStub, setTimeout, clearTimeout, setInterval, clearInterval, console, URL };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(readFileSync(BG, "utf8"), ctx, { filename: BG });
  return { ctx, calls, sandbox };
}

const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const posts = (calls) => calls.filter((c) => c.method === "POST");

const BILI_TAB = { id: 11, windowId: 1, active: true, url: "https://www.bilibili.com/video/BV1xx", title: "视频" };
const WIN = { id: 1, focused: true };

test("前台窗口 + B站标签：标签推送正常发出", async () => {
  const { ctx, calls } = makeContext({
    win: WIN, tabs: [BILI_TAB], statusBody: JSON.stringify({ online: true, last_seen: 0, bound: true }),
  });
  await flush();
  calls.length = 0;
  await vm.runInContext("pushTab()", ctx);
  const sent = posts(calls).filter((c) => c.url.endsWith("/api/extension-tab"));
  assert.equal(sent.length, 1, "应推送一次标签");
  assert.equal(JSON.parse(sent[0].body).url, BILI_TAB.url);
});

test("窗口失焦（focused=false）：标签/实况/截图一条都不推", async () => {
  const { ctx, calls } = makeContext({
    win: { id: 1, focused: false }, tabs: [BILI_TAB], statusBody: JSON.stringify({ online: true }),
  });
  await flush();
  calls.length = 0;
  await vm.runInContext("Promise.all([pushTab(), pushDom(), pushShot()])", ctx);
  assert.equal(calls.length, 0, "失焦窗口不应发任何请求（含握手探测）");
});

test("8765 被其它程序占用（返回 HTML）：零 POST，不外泄 cookie", async () => {
  const { ctx, calls } = makeContext({
    win: WIN, tabs: [BILI_TAB], statusBody: "<html><body>frontline_td server</body></html>",
  });
  await flush();
  calls.length = 0;
  await vm.runInContext("Promise.all([pushCookie(), pushTab(), pushDom(), pushShot()])", ctx);
  assert.equal(posts(calls).length, 0, "对端不是插件时不允许 POST 任何数据");
});

test("前台标签是本地文件：不推送也不截图", async () => {
  const captured = {};
  const { ctx, calls } = makeContext({
    win: WIN, tabs: [{ id: 12, windowId: 1, active: true, url: "file:///C:/secret/a.html", title: "本地" }],
    statusBody: JSON.stringify({ online: true }), captured,
  });
  await flush();
  calls.length = 0;
  await vm.runInContext("Promise.all([pushTab(), pushShot()])", ctx);
  assert.equal(posts(calls).length, 0, "file:// 页面不应进入推送链路");
  assert.equal(captured.windowId, undefined, "file:// 页面不应触发截图");
});

test("截图绑定到标签所在窗口（不是 null）", async () => {
  const captured = {};
  const [win1tab] = [BILI_TAB];
  const { ctx } = makeContext({
    win: WIN, tabs: [win1tab], statusBody: JSON.stringify({ online: true }), captured,
  });
  await flush();
  await vm.runInContext("pushShot()", ctx);
  assert.equal(captured.windowId, 1, "captureVisibleTab 必须传 tab.windowId");
  assert.equal(captured.opts.format, "jpeg");
  assert.equal(captured.opts.quality, 45);
});

test("拿不到焦点窗口时静默不推（不抛 Unchecked runtime.lastError）", async () => {
  const { ctx, calls } = makeContext({
    win: new Error("No last-focused window"), tabs: [BILI_TAB], statusBody: JSON.stringify({ online: true }),
  });
  await flush();
  calls.length = 0;
  await vm.runInContext("Promise.all([pushTab(), pushDom(), pushShot()])", ctx);
  assert.equal(calls.length, 0);
});
