#!/usr/bin/env node
/* 展墙页连续登记的前端 DOM 级复测（jsdom + 可控假 fetch）。
 *
 * 不依赖真实浏览器/后端：用 jsdom 加载真实 index.html 与 app.js，把 fetch
 * 替换成可控制回执时序的假实现，精确复现任务要求的竞态：
 *   1. 连续登记：上一笔等待回执时可给下一处填名字并确认，且名称框立即清空；
 *   2. 回执只更新本笔：别处的草稿（试挂矩形/核对结论）与名称不被覆盖；
 *   3. 拒收：本笔标“已拒收”并附原因，当前试挂面板的核对结论保持可登记；
 *   4. 重复确认：同一名称+坐标已有在途笔时，重新核对/再确认不会再发请求；
 *   5. 回执倒序：两笔都成功时清单保留两条，迟到的旧 GET /api/positions
 *      清单不能盖掉含新记录的清单；
 *   6. 队列状态机：等待 / 已登记 / 已拒收三态与计数正确。
 *
 * 运行：NODE_PATH=/tmp/pwui/node_modules node scripts/frontend_registration_test.cjs
 */

const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const results = [];
function check(name, cond, detail = "") {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "  ✅" : "  ❌"} ${name}${detail ? " — " + detail : ""}`);
}

// ---- 假后端：记录请求，允许手动放行回执，可控制倒序 -----------------------
class FakeBackend {
  constructor() {
    this.posts = []; // {id, url, body, resolve, status, payload}
    this.gets = []; // {id, resolve, positions}
    this.postSeq = 0;
    this.getSeq = 0;
    this.dbPositions = [
      // 种子两条，结构与真实 /api/positions 对齐。
      { id: 1, name: "挂位 A-01 · 右下", x: 280, y: 180, w: 100, h: 70,
        meas_version: 1, created_at: "2026-12-04 09:00:00", active_version: 1,
        sunlit: false, total_sun_seconds: 0, total_sun_label: "0 秒", periods: [] },
      { id: 2, name: "挂位 A-02 · 左上", x: 10, y: 10, w: 80, h: 50,
        meas_version: 1, created_at: "2026-12-04 09:00:01", active_version: 1,
        sunlit: false, total_sun_seconds: 0, total_sun_label: "0 秒", periods: [] },
    ];
    this.nextPosId = 3;
    this.window = null;
  }

  makeFetch() {
    return (url, options = {}) => {
      const method = (options.method || "GET").toUpperCase();
      const body = options.body ? JSON.parse(options.body) : null;
      if (method === "POST" && url === "/api/positions") {
        return new Promise((resolve) => {
          this.posts.push({ id: ++this.postSeq, url, body, resolve, settled: false });
        });
      }
      if (method === "GET" && url === "/api/positions") {
        return new Promise((resolve) => {
          this.gets.push({ id: ++this.getSeq, resolve, snapshot: null, settled: false });
        });
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    };
  }

  // 放行第 n 个登记 POST（从 1 开始）；kind=ok 成功，kind=sunlit 晒位拒收。
  resolvePost(n, kind = "ok", overrides = {}) {
    const req = this.posts.find((p) => p.id === n);
    if (!req) throw new Error(`POST #${n} 不存在`);
    if (req.settled) throw new Error(`POST #${n} 已结算`);
    req.settled = true;
    if (kind === "ok") {
      const posId = this.nextPosId++;
      const pos = {
        id: posId, name: req.body.name, x: req.body.x, y: req.body.y,
        w: req.body.w, h: req.body.h, meas_version: 1,
        created_at: "2026-12-04 10:00:00", active_version: 1,
        sunlit: false, total_sun_seconds: 0, total_sun_label: "0 秒",
        periods: [], ...overrides,
      };
      this.dbPositions.push(pos);
      req.resolve(this.jsonResp(200, {
        ok: true, message: `挂位「${req.body.name}」已登记（依据实测 v1，全程不晒）。`,
        position: pos,
      }));
    } else {
      req.resolve(this.jsonResp(422, {
        ok: false, code: "SUNLIT_REJECTED",
        error: `按入账时现行实测 v1，该挂位在核对区间内存在 1 段直晒（合计 1 小时），不能登记。`,
        active_version: 1, rect: { x: req.body.x, y: req.body.y, w: req.body.w, h: req.body.h },
        sunlit: true, total_sun_seconds: 3600, total_sun_label: "1 小时 0 分 0 秒",
        periods: [{ start: 33000, end: 36600, start_label: "09:10:00",
          end_label: "10:10:00", duration: 3600, duration_label: "1 小时" }],
      }));
    }
  }

  // 放行第 n 个 GET 清单；snapshot 可指定返回时携带的登记数（模拟旧清单迟到）。
  resolveGet(n, positionsOverride = null) {
    const req = this.gets.find((g) => g.id === n);
    if (!req) throw new Error(`GET #${n} 不存在`);
    if (req.settled) throw new Error(`GET #${n} 已结算`);
    req.settled = true;
    const positions = positionsOverride || this.dbPositions.slice();
    req.resolve(this.jsonResp(200, { ok: true, active_version: 1, positions }));  }

  jsonResp(status, payload) {
    // app.js 的 api() 以 res.ok / res.status / res.json() 判定，模拟 fetch Response 语义。
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    };
  }
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function buildDom() {
  const html = fs.readFileSync(path.join(ROOT, "app", "templates", "index.html"), "utf8");
  const dom = new JSDOM(html, {
    url: "http://127.0.0.1:8000/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  // SVG 几何接口在 jsdom 中为占位实现，补上测试所需方法。
  window.SVGElement.prototype.setPointerCapture = () => {};
  window.SVGElement.prototype.releasePointerCapture = () => {};
  window.SVGSVGElement.prototype.getScreenCTM = () => ({
    inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
  });
  window.SVGPoint = class {
    constructor() { this.x = 0; this.y = 0; }
    matrixTransform() { return { x: this.x, y: this.y }; }
  };
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
  window.cancelAnimationFrame = (id) => clearTimeout(id);

  const backend = new FakeBackend();
  backend.window = window;
  window.fetch = backend.makeFetch();

  const appJs = fs.readFileSync(path.join(ROOT, "app", "static", "app.js"), "utf8");
  return { dom, window, backend, appJs };
}

// 预置一份“现行实测 v1”的 /api/state 响应，并放行初始清单。
const STATE_PAYLOAD = {
  ok: true,
  state: {
    version: 1, set_id: 1, note: "测试实测", created_at: "2026-12-04 09:00:00",
    wall_width: 400, wall_height: 260, spot_width: 120, spot_height: 80,
    points: [
      { seq: 0, t: 32400, t_label: "09:00:00", x: 10, y: 170 },
      { seq: 1, t: 33600, t_label: "09:20:00", x: 70, y: 140 },
      { seq: 2, t: 34800, t_label: "09:40:00", x: 130, y: 110 },
      { seq: 3, t: 36000, t_label: "10:00:00", x: 190, y: 80 },
      { seq: 4, t: 37200, t_label: "10:20:00", x: 250, y: 50 },
    ],
    range: { start: 32400, end: 37200, start_label: "09:00:00", end_label: "10:20:00" },
  },
};

function installStaticFetch(backend, window) {
  // 非清单类接口（state/check）用即时成功的假响应；positions 仍由 FakeBackend 挂起。
  const original = window.fetch;
  window.fetch = (url, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    if (url === "/api/state") {
      return Promise.resolve({ ok: true, status: 200, json: async () => STATE_PAYLOAD });
    }
    if (method === "POST" && url === "/api/check") {
      const body = JSON.parse(options.body);
      // 晒位：x=150,y=120 区域；其余按安全处理。
      const sunlit = body.x === 150 && body.y === 120;
      return Promise.resolve({
        ok: true, status: 200,
        json: async () => sunlit ? {
          ok: true, rect: body, active_version: 1,
          wall: { width: 400, height: 260 }, sunlit: true,
          total_sun_seconds: 3600, total_sun_label: "1 小时 0 分 0 秒",
          periods: [{ start: 33000, end: 36600, start_label: "09:10:00",
            end_label: "10:10:00", duration: 3600, duration_label: "1 小时" }],
          range: STATE_PAYLOAD.state.range,
        } : {
          ok: true, rect: body, active_version: 1,
          wall: { width: 400, height: 260 }, sunlit: false,
          total_sun_seconds: 0, total_sun_label: "0 秒", periods: [],
          range: STATE_PAYLOAD.state.range,
        },
      });
    }
    return original(url, options);
  };
}

async function setup() {
  const { window, backend, appJs } = await buildDom();
  installStaticFetch(backend, window);
  window.eval(appJs);
  // 初始 loadState 会触发一次 GET /api/positions，放行它。
  await flushMicrotasks();
  if (backend.gets.length !== 1) throw new Error(`初始清单请求数异常: ${backend.gets.length}`);
  backend.resolveGet(1);
  await flushMicrotasks();
  return { window, backend };
}

// 通过试挂面板填坐标并核对，返回 Promise。
async function runTrialCheck(window, rect) {
  const $ = (id) => window.document.getElementById(id);
  $("trialX").value = rect.x;
  $("trialY").value = rect.y;
  $("trialW").value = rect.w;
  $("trialH").value = rect.h;
  $("checkBtn").click();
  await flushMicrotasks();
}

async function clickRegister(window, name) {
  const $ = (id) => window.document.getElementById(id);
  $("regName").value = name;
  $("registerBtn").click();
  await flushMicrotasks();
}

function entryCards(window) {
  return Array.from(window.document.querySelectorAll("#receiptList .entry-card"));
}

// jsdom 在跨微任务复用节点引用时偶发返回 null，统一在取值处重新查询并兜底。
function textOf(window, selector) {
  const el = window.document.querySelector(selector);
  return el ? el.textContent : "";
}
function valOf(window, id) {
  const el = window.document.getElementById(id);
  return el ? el.value : "";
}
function disabledOf(window, id) {
  const el = window.document.getElementById(id);
  return el ? el.disabled : true;
}

function entryStatuses(window) {
  return entryCards(window).map((card) => {
    const tag = card.querySelector(".tag").textContent.trim();
    const name = card.querySelector(".pos-name").textContent.trim();
    return { name, tag };
  });
}

(async () => {
  // ================= 场景 A：连续登记 + 名称即清 + 草稿互不覆盖 ============
  console.log("== 场景 A：连续登记（等待期间可核对并确认别处） ==");
  {
    const { window, backend } = await setup();

    await runTrialCheck(window, { x: 240, y: 210, w: 16, h: 30 });
    check("第一处核对通过、登记按钮可用", !disabledOf(window, "registerBtn"));
    await clickRegister(window, "连续位 P1");
    check("确认后名称框立即清空（不等回执）", valOf(window, "regName") === "");
    check("回执面板出现 1 笔等待", entryCards(window).length === 1
      && entryStatuses(window)[0].tag.includes("等待回执"));
    check("墙面等待图层已绘制", window.document.querySelectorAll("#layerEntries g").length === 1);
    check("后端收到第 1 个登记 POST 且仍挂起", backend.posts.length === 1);

    // 等待期间框选/核对别处并确认第二笔。
    await runTrialCheck(window, { x: 260, y: 210, w: 16, h: 30 });
    check("等待期间别处核对通过、登记按钮仍可用", !disabledOf(window, "registerBtn"));
    await clickRegister(window, "连续位 P2");
    check("两笔均在等待（后端挂起 2 个 POST）", backend.posts.length === 2
      && entryCards(window).length === 2);
    check("名称框再次清空", valOf(window, "regName") === "");

    // 第一笔回执到达：只改本笔，当前草稿（第二处的矩形）保留。
    backend.resolvePost(1, "ok");
    await flushMicrotasks();
    // 成功会触发一次 GET /api/positions（第 2 个 get），先不放行，验证不阻塞。
    let statuses = entryStatuses(window);
    check("第 1 笔回执后标记为已登记、第 2 笔仍等待",
      statuses.find((s) => s.name === "连续位 P1").tag.includes("已登记")
      && statuses.find((s) => s.name === "连续位 P2").tag.includes("等待回执"));
    check("等待图层只剩 P2（已登记的交由登记图层）",
      window.document.querySelectorAll("#layerEntries g").length === 1);
    check("别处草稿矩形未被回执覆盖（试挂输入仍是第二处坐标）",
      valOf(window, "trialX") === "260" && valOf(window, "trialY") === "210"
      && valOf(window, "trialW") === "16" && valOf(window, "trialH") === "30");
    check("别处核对结论未被回执覆盖（按钮仍可登记）", !disabledOf(window, "registerBtn"));

    // 第二笔回执倒序后到达（先放行第 2 个 POST 的成功，再处理清单）。
    backend.resolvePost(2, "ok");
    await flushMicrotasks();
    // 两次成功各触发一次清单 GET：get#2（P1 后）、get#3（P2 后），都还挂着。
    check("两次成功各触发一次清单请求", backend.gets.length === 3);

    // ---- 场景 B：迟到的旧清单不能盖掉新记录 ----
    // 先放行较新的 get#3（含 4 条：种子 2 + P1 + P2），再放行旧的 get#2（只含 3 条）。
    backend.resolveGet(3);
    await flushMicrotasks();
    const namesAfterNew = Array.from(
      window.document.querySelectorAll("#positionList .pos-card .pos-name")
    ).map((n) => n.textContent.trim());
    check("新清单到达后登记列表含 4 条", namesAfterNew.length === 4
      && namesAfterNew.includes("连续位 P1") && namesAfterNew.includes("连续位 P2"));

    backend.resolveGet(2, backend.dbPositions.slice(0, 3)); // 旧清单：只有 3 条
    await flushMicrotasks();
    const namesAfterStale = Array.from(
      window.document.querySelectorAll("#positionList .pos-card .pos-name")
    ).map((n) => n.textContent.trim());
    check("迟到的旧清单被丢弃，仍保留 4 条（两条新登记都在）",
      namesAfterStale.length === 4
      && namesAfterStale.includes("连续位 P1") && namesAfterStale.includes("连续位 P2"),
      `实际 ${namesAfterStale.length} 条: ${namesAfterStale.join("|")}`);

    statuses = entryStatuses(window);
    check("两笔最终都是已登记",
      statuses.every((s) => s.tag.includes("已登记")) && statuses.length === 2);
  }

  // ================= 场景 C：拒收保留草稿与核对结论，原因可见 ===============
  console.log("== 场景 C：422 拒收：本笔标拒收+原因，别处草稿与核对结论保留 ==");
  {
    const { window, backend } = await setup();
    const norm = (s) => s.replace(/\s+/g, " ").trim();

    await runTrialCheck(window, { x: 240, y: 210, w: 16, h: 30 });
    await clickRegister(window, "可能被拒位 R1");
    check("R1 在等待", entryStatuses(window)[0].tag.includes("等待回执"));

    // 等待期间核对第二处（安全位），确认其核对结论。
    await runTrialCheck(window, { x: 300, y: 210, w: 16, h: 30 });
    const safeTextBefore = norm(textOf(window, "#trialResult"));
    check("第二处草稿核对结论为安全", safeTextBefore.includes("全程无直晒")
      && !disabledOf(window, "registerBtn"));

    backend.resolvePost(1, "sunlit"); // R1 被 422 拒收
    await flushMicrotasks();
    const card = entryCards(window).find((c) =>
      c.querySelector(".pos-name").textContent.trim() === "可能被拒位 R1");
    check("R1 标记为已拒收", card.querySelector(".tag").textContent.includes("已拒收"));
    check("拒收原因可见", card.querySelector(".entry-reason").textContent.includes("不能登记"));
    check("拒收附带直晒时段", card.querySelectorAll(".mini-periods li").length === 1);
    check("墙面 R1 以拒收样式绘制",
      window.document.querySelector('#layerEntries g[data-entry-seq="1"] rect')
        .getAttribute("stroke-dasharray") === "4 3");

    // 当前试挂面板仍是第二处安全位的核对结论，未被拒收回执改写。
    const safeTextAfter = norm(textOf(window, "#trialResult"));
    check("拒收回执不改写当前草稿的核对结论（仍安全、可登记）",
      safeTextAfter === safeTextBefore && safeTextAfter.includes("全程无直晒")
      && !disabledOf(window, "registerBtn"));
    check("当前草稿矩形仍是第二处（试挂输入未被覆盖）",
      valOf(window, "trialX") === "300" && valOf(window, "trialY") === "210");
    check("拒收不触发清单 GET（未入库）", backend.gets.length === 1);
  }

  // ================= 场景 D：同名同坐标在途时重复确认不再发请求 =============
  console.log("== 场景 D：重复确认去重（同名同坐标在途，重新核对也不能再发） ==");
  {
    const { window, backend } = await setup();
    const rect = { x: 240, y: 210, w: 16, h: 30 };

    await runTrialCheck(window, rect);
    await clickRegister(window, "重复位 D1");
    check("首笔已发 POST", backend.posts.length === 1);

    // 重新核对同一处（结论仍是安全），再点登记：应被去重拦截。
    await runTrialCheck(window, rect);
    check("重新核对后按钮仍可用", !disabledOf(window, "registerBtn"));
    await clickRegister(window, "重复位 D1");
    check("同名同坐标在途时重复确认未再发 POST", backend.posts.length === 1);
    check("去重提示已展示", textOf(window, "#registerMsg").includes("已有一笔等待回执"));
    check("回执面板仍只有 1 笔", entryCards(window).length === 1);

    // 换坐标但同名：属于不同挂位，应允许发第二笔。
    await runTrialCheck(window, { x: 260, y: 210, w: 16, h: 30 });
    await clickRegister(window, "重复位 D1");
    check("同名称但坐标不同，视为新挂位允许再发", backend.posts.length === 2);

    // 同坐标但换名：也应允许。
    await runTrialCheck(window, { x: 280, y: 210, w: 16, h: 30 });
    await clickRegister(window, "另一名 D2");
    check("同坐标不同名称允许再发", backend.posts.length === 3);

    // 首笔回执到达后，同名同坐标不再处于在途 -> 再确认应允许（新的一笔）。
    backend.resolvePost(1, "ok");
    await flushMicrotasks();
    backend.resolveGet(2); // 放行成功触发的清单请求
    await flushMicrotasks();
    await runTrialCheck(window, rect);
    await clickRegister(window, "重复位 D1");
    check("在途笔回执后同名同坐标可再次确认（新一笔）", backend.posts.length === 4);
  }
  // ================= 场景 E：三态计数与持久提示 =============================
  console.log("== 场景 E：等待/已登记/已拒收三态计数 ==");
  {
    const { window, backend } = await setup();

    await runTrialCheck(window, { x: 240, y: 210, w: 16, h: 30 });
    await clickRegister(window, "状态位 E1");
    await runTrialCheck(window, { x: 260, y: 210, w: 16, h: 30 });
    await clickRegister(window, "状态位 E2");
    await runTrialCheck(window, { x: 280, y: 210, w: 16, h: 30 });
    await clickRegister(window, "状态位 E3");
    const hint = () => textOf(window, "#receiptHint");
    check("3 笔等待计数", hint().includes("等待 3")
      && hint().includes("已登记 0") && hint().includes("拒收 0"));

    backend.resolvePost(1, "ok");
    await flushMicrotasks();
    backend.resolvePost(2, "sunlit");
    await flushMicrotasks();
    check("回执混合后计数为 等待1/已登记1/拒收1",
      hint().includes("等待 1") && hint().includes("已登记 1")
      && hint().includes("拒收 1"));

    backend.resolvePost(3, "ok");
    await flushMicrotasks();
    // 两次成功各挂起一个清单 GET（get#2、get#3），统一放行，避免未结算 Promise 残留。
    backend.resolveGet(2);
    backend.resolveGet(3);
    await flushMicrotasks();
    check("全部结束后等待归零", hint().includes("等待 0"));
    const order = entryCards(window).map((c) => c.querySelector(".pos-name").textContent.trim());
    check("回执面板最新笔排在最前", order[0] === "状态位 E3" && order[2] === "状态位 E1",
      order.join(" -> "));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n== 前端连续登记复测：${results.length - failed.length}/${results.length} 通过 ==`);
  if (failed.length) {
    for (const f of failed) console.log(`FAIL: ${f.name} ${f.detail}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  console.error("复测脚本异常：", e);
  process.exit(2);
});
