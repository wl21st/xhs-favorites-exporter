const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");

function createFakeTimers() {
  let now = Date.parse("2026-09-30T00:00:00.000Z");
  let nextId = 1;
  const tasks = new Map();

  function schedule(fn, delay, interval) {
    const id = nextId++;
    const wait = Math.max(0, Number(delay) || 0);
    tasks.set(id, { id, fn, time: now + wait, interval: interval ? Math.max(1, wait) : 0 });
    return id;
  }

  function clear(id) {
    tasks.delete(id);
  }

  function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let nextTask = null;
      for (const task of tasks.values()) {
        if (task.time <= target && (!nextTask || task.time < nextTask.time)) {
          nextTask = task;
        }
      }
      if (!nextTask) {
        break;
      }
      now = nextTask.time;
      if (nextTask.interval) {
        nextTask.time = now + nextTask.interval;
      } else {
        tasks.delete(nextTask.id);
      }
      nextTask.fn();
    }
    now = target;
  }

  return {
    now: () => now,
    setTimeout: (fn, delay) => schedule(fn, delay, false),
    clearTimeout: clear,
    setInterval: (fn, delay) => schedule(fn, delay, true),
    clearInterval: clear,
    advanceBy,
    pendingCount: () => tasks.size
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push({ listener, once: Boolean(options && options.once) });
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type);
      if (!list) {
        return;
      }
      listeners.set(type, list.filter((entry) => entry.listener !== listener));
    },
    dispatchEvent(event) {
      const list = (listeners.get(event.type) || []).slice();
      for (const entry of list) {
        if (entry.once) {
          this.removeEventListener(event.type, entry.listener);
        }
        entry.listener.call(this, event);
      }
      return true;
    }
  };
}

function createShadowRoot() {
  const roles = {};
  const actions = {};
  ["mode", "count", "token-missing", "sources", "status"].forEach((role) => {
    roles[role] = { textContent: "" };
  });
  ["start", "stop", "scan", "export", "reset"].forEach((action) => {
    const target = createEventTarget();
    actions[action] = Object.assign(target, {
      disabled: false,
      click() {
        if (!this.disabled) {
          this.dispatchEvent({ type: "click" });
        }
      }
    });
  });

  return {
    innerHTML: "",
    roles,
    actions,
    querySelector(selector) {
      const roleMatch = selector.match(/^\[data-role="([^"]+)"\]$/);
      if (roleMatch) {
        return roles[roleMatch[1]] || null;
      }
      const actionMatch = selector.match(/^\[data-action="([^"]+)"\]$/);
      if (actionMatch) {
        return actions[actionMatch[1]] || null;
      }
      return null;
    }
  };
}

function createBrowserHarness(initialUrl) {
  const timers = createFakeTimers();
  const parsedInitial = new URL(initialUrl);
  const windowTarget = createEventTarget();
  const observers = [];
  const xhrs = [];
  const exportsList = [];
  const blobs = new Map();
  let blobCounter = 1;

  const state = {
    overlayOpen: false,
    activeList: null,
    activeTabElement: null,
    scroller: {
      scrollTop: 0,
      clientHeight: 400,
      scrollHeight: 1200,
      scrollBy({ top }) {
        this.scrollTop = Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top);
      }
    }
  };

  function createElement(tagName) {
    const target = createEventTarget();
    const attrs = {};
    let shadow = null;
    const el = Object.assign(target, {
      tagName: String(tagName).toUpperCase(),
      id: "",
      src: "",
      href: "",
      download: "",
      async: false,
      style: {},
      children: [],
      parentElement: null,
      setAttribute(name, value) {
        attrs[name] = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      attachShadow() {
        shadow = createShadowRoot();
        el.shadowRoot = shadow;
        return shadow;
      },
      appendChild(child) {
        child.parentElement = el;
        el.children.push(child);
        if (child.tagName === "SCRIPT" && child.src) {
          const fileName = child.src.replace("chrome-extension://test/", "");
          runScriptFile(fileName);
          child.dispatchEvent({ type: "load" });
        }
        return child;
      },
      remove() {
        if (el.parentElement) {
          el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
          el.parentElement = null;
        }
      },
      click() {
        if (el.tagName === "A" && el.href && blobs.has(el.href)) {
          exportsList.push({
            download: el.download,
            payload: JSON.parse(blobs.get(el.href))
          });
        }
        el.dispatchEvent({ type: "click" });
      }
    });
    return el;
  }

  const documentObject = {
    head: createElement("head"),
    body: createElement("body"),
    documentElement: createElement("html"),
    scrollingElement: state.scroller,
    createElement,
    querySelector(selector) {
      if (selector.includes("role=\"dialog\"") || selector.includes("data-xhs-overlay")) {
        return state.overlayOpen ? { id: "overlay" } : null;
      }
      if (selector === "[data-xhs-active-tab]") {
        return state.activeTabElement;
      }
      if (state.activeList && selector === state.activeList.selector) {
        return state.activeList;
      }
      return null;
    }
  };

  class FakeXMLHttpRequest {
    constructor() {
      this._target = createEventTarget();
      this.status = 0;
      this.responseText = "";
      this.response = null;
      this.responseType = "";
      this.responseURL = "";
      xhrs.push(this);
    }
    addEventListener(type, fn, opts) {
      this._target.addEventListener(type, fn, opts);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    send(body) {
      this.body = body;
    }
    respond({ status = 200, json, responseText, responseType = "", responseURL }) {
      this.status = status;
      this.responseType = responseType;
      this.responseURL = responseURL || this.url;
      if (responseType === "json") {
        this.response = json;
      } else {
        this.responseText = responseText != null ? responseText : JSON.stringify(json);
      }
      this._target.dispatchEvent({ type: "load" });
    }
    fail(eventName) {
      this.status = 0;
      this._target.dispatchEvent({ type: eventName });
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {}
    trigger(records) {
      this.callback(records || []);
    }
  }

  class FakeBlob {
    constructor(parts) {
      this.text = parts.join("");
    }
  }

  const location = {
    origin: parsedInitial.origin,
    pathname: parsedInitial.pathname,
    search: parsedInitial.search
  };

  function updateLocation(nextUrl) {
    const resolved = new URL(nextUrl, location.origin);
    location.origin = resolved.origin;
    location.pathname = resolved.pathname;
    location.search = resolved.search;
  }

  const windowObject = Object.assign(windowTarget, {
    location,
    document: documentObject,
    innerHeight: 800,
    XMLHttpRequest: FakeXMLHttpRequest,
    MutationObserver: FakeMutationObserver,
    CustomEvent: function CustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    Blob: FakeBlob,
    URL: Object.assign(function TestURL(input, base) {
      return new URL(input, base);
    }, {
      createObjectURL(blob) {
        const url = "blob:test/" + blobCounter++;
        blobs.set(url, blob.text);
        return url;
      },
      revokeObjectURL(url) {
        blobs.delete(url);
      }
    }),
    getComputedStyle(node) {
      return (node && node.style) || {};
    },
    history: {
      pushState(_state, _title, url) {
        updateLocation(url);
      },
      replaceState(_state, _title, url) {
        updateLocation(url);
      }
    },
    postMessage(data, targetOrigin) {
      windowTarget.dispatchEvent({
        type: "message",
        source: windowObject.window,
        origin: targetOrigin,
        data
      });
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });
  windowObject.window = windowObject;

  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [timers.now()]));
    }
    static now() {
      return timers.now();
    }
  }

  const sandbox = vm.createContext(Object.assign(windowObject, {
    document: documentObject,
    XMLHttpRequest: FakeXMLHttpRequest,
    MutationObserver: FakeMutationObserver,
    CustomEvent: windowObject.CustomEvent,
    Blob: FakeBlob,
    URL: windowObject.URL,
    Date: FakeDate,
    chrome: {
      runtime: {
        getURL: (file) => "chrome-extension://test/" + file
      }
    },
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  }));
  const vmGlobal = vm.runInContext("this", sandbox);
  sandbox.window = vmGlobal;
  sandbox.self = vmGlobal;
  sandbox.globalThis = vmGlobal;

  function runScriptFile(fileName) {
    const code = fs.readFileSync(path.join(ROOT, fileName), "utf8");
    vm.runInContext(code, sandbox, { filename: fileName });
  }

  function panel() {
    const host = documentObject.body.children.find((node) => node.id === "xhs-favorites-exporter-host");
    assert.ok(host && host.shadowRoot, "content-script panel should be mounted");
    return host.shadowRoot;
  }

  return {
    window: windowObject,
    document: documentObject,
    timers,
    state,
    xhrs,
    exportsList,
    observers,
    runScriptFile,
    panel,
    setInitialState(nextState) {
      windowObject.__INITIAL_STATE__ = nextState;
    },
    setActiveList(mode, anchors) {
      state.activeList = {
        selector: `[data-xhs-collection="${mode}"]`,
        style: { overflowY: "auto" },
        scrollTop: state.scroller.scrollTop,
        clientHeight: 400,
        scrollHeight: 1200,
        scrollBy({ top }) {
          this.scrollTop = Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top);
        },
        closest: () => null,
        querySelectorAll: () => anchors
      };
    },
    triggerDomMutation(records) {
      observers.forEach((observer) => observer.trigger(records));
    }
  };
}

function makeAnchor(href, title) {
  return {
    href,
    textContent: title,
    getAttribute: (name) => (name === "href" ? href : null),
    querySelector: () => null,
    closest: () => null
  };
}

function testFavoritesEndToEndAndExport() {
  const env = createBrowserHarness("https://www.xiaohongshu.com/user/profile/profile-42");
  env.setInitialState({
    activeTab: { key: "favorites", label: "收藏" },
    user: {
      profile: { userId: "profile-42" },
      notes: [
        { tab_key: "posted", items: [{ id: "posted-1", xsec_token: "posted-tok" }] },
        { tab_key: "favorites", items: [{ id: "fav-ssr-1", xsec_token: "ssr-tok-1", displayTitle: "SSR Note" }] }
      ],
      noteQueries: [
        { tab_key: "posted", cursor: "p1", has_more: true },
        { tab_key: "favorites", cursor: "c1", has_more: true }
      ]
    }
  });
  env.setActiveList("favorites", [
    makeAnchor("/explore/fav-dom-1", "DOM Only First")
  ]);

  env.runScriptFile("exporter-core.js");
  env.runScriptFile("content-script.js");

  const ui = env.panel();
  assert.strictEqual(ui.roles.mode.textContent, "模式：收藏");
  assert.strictEqual(ui.actions.start.disabled, false);

  // Start collection: scans DOM, requests initial snapshot, and schedules scroll ticks
  ui.actions.start.click();
  assert.strictEqual(ui.actions.start.disabled, true);
  assert.strictEqual(ui.actions.stop.disabled, false);
  assert.strictEqual(ui.roles.count.textContent, "2");
  assert.strictEqual(ui.roles["token-missing"].textContent, "1");

  // Simulate XHR pagination response enriching DOM-only note with xsec_token + adding a new note
  const xhr = new env.window.XMLHttpRequest();
  xhr.open("POST", "https://www.xiaohongshu.com/api/sns/web/v2/note/collect/page");
  xhr.send(JSON.stringify({ profile_id: "profile-42", cursor: "c1" }));
  xhr.respond({
    status: 200,
    json: {
      code: 0,
      data: {
        has_more: false,
        cursor: "c2",
        notes: [
          { id: "fav-dom-1", xsec_token: "xhr-tok-enriched", displayTitle: "Enriched Title" },
          { id: "fav-xhr-2", xsec_token: "xhr-tok-2", displayTitle: "XHR Second" }
        ]
      }
    }
  });

  assert.strictEqual(ui.roles.count.textContent, "3");
  assert.strictEqual(ui.roles["token-missing"].textContent, "0");

  // Advance scroll to bottom; has_more === false should auto-stop cleanly
  env.state.activeList.scrollTop = 760;
  env.timers.advanceBy(1600);
  assert.strictEqual(ui.actions.start.disabled, false);
  assert.ok(ui.roles.status.textContent.includes("已确认没有更多页面"));

  // Export JSON and verify contract
  ui.actions.export.click();
  assert.strictEqual(env.exportsList.length, 1);
  const exported = env.exportsList[0].payload;
  assert.strictEqual(exported.feed, "favorites");
  assert.strictEqual(exported.total_items, 3);
  assert.strictEqual(exported.missing_token_count, 0);
  const enriched = exported.items.find((item) => item.note_id === "fav-dom-1");
  assert.deepStrictEqual(enriched.sources, ["dom", "xhr"]);
  assert.strictEqual(enriched.xsec_token, "xhr-tok-enriched");
}

function testOverlaySuspensionAndNavigationIsolation() {
  const env = createBrowserHarness("https://www.xiaohongshu.com/user/profile/profile-42");
  env.setInitialState({
    activeTab: { key: "favorites", label: "收藏" },
    user: { profile: { userId: "profile-42" }, notes: [], noteQueries: [] }
  });
  env.setActiveList("favorites", [makeAnchor("/explore/fav-1?xsec_token=t1", "Fav 1")]);

  env.runScriptFile("exporter-core.js");
  env.runScriptFile("content-script.js");

  const ui = env.panel();
  ui.actions.start.click();
  assert.strictEqual(ui.roles.count.textContent, "1");

  // Open detail overlay -> should pause scanning and scrolling
  env.state.overlayOpen = true;
  env.triggerDomMutation([{ type: "childList" }]);
  assert.ok(ui.roles.status.textContent.includes("详情浮层已打开"));

  // Close overlay -> resumes
  env.state.overlayOpen = false;
  env.triggerDomMutation([{ type: "childList" }]);
  assert.ok(ui.roles.status.textContent.includes("详情浮层已关闭"));

  // Start an in-flight favorites XHR, then navigate to homepage before it resolves
  const staleXhr = new env.window.XMLHttpRequest();
  staleXhr.open("POST", "https://www.xiaohongshu.com/api/sns/web/v2/note/collect/page");
  staleXhr.send(JSON.stringify({ profile_id: "profile-42" }));

  env.setInitialState({ feed: { feeds: [{ id: "home-1", xsec_token: "home-tok" }] } });
  env.setActiveList("homepage", []);
  env.window.history.pushState({}, "", "/");
  env.timers.advanceBy(10);

  // Navigation must clear previous items, stop running, and switch mode
  assert.strictEqual(ui.roles.mode.textContent, "模式：首页");
  assert.strictEqual(ui.roles.count.textContent, "0");
  assert.strictEqual(ui.actions.start.disabled, false);
  assert.strictEqual(ui.actions.stop.disabled, true);

  // Late response from old generation must be dropped without polluting homepage
  staleXhr.respond({
    status: 200,
    json: { code: 0, data: { notes: [{ id: "stale-fav", xsec_token: "stale" }], has_more: false } }
  });
  assert.strictEqual(ui.roles.count.textContent, "0");
  assert.strictEqual(ui.roles.mode.textContent, "模式：首页");
}

function testHttp429StopsAndPreservesItems() {
  const env = createBrowserHarness("https://www.xiaohongshu.com/");
  env.setInitialState({
    feed: {
      feeds: [{ id: "home-ssr-1", xsec_token: "home-tok-1", displayTitle: "Home SSR" }]
    }
  });
  env.setActiveList("homepage", []);

  env.runScriptFile("exporter-core.js");
  env.runScriptFile("content-script.js");

  const ui = env.panel();
  ui.actions.start.click();
  assert.strictEqual(ui.roles.count.textContent, "1");
  assert.strictEqual(ui.actions.stop.disabled, false);

  const xhr = new env.window.XMLHttpRequest();
  xhr.open("POST", "https://www.xiaohongshu.com/api/sns/web/v1/homefeed");
  xhr.send(JSON.stringify({ category: "homefeed" }));
  xhr.respond({
    status: 429,
    json: { code: 0, data: { notes: [{ id: "should-ignore" }] } }
  });

  // Collection must stop on 429, report error, and preserve existing exportable record
  assert.strictEqual(ui.actions.start.disabled, false);
  assert.strictEqual(ui.actions.stop.disabled, true);
  assert.strictEqual(ui.roles.count.textContent, "1");
  assert.strictEqual(ui.actions.export.disabled, false);
  assert.ok(ui.roles.status.textContent.includes("429"));
}

[
  testFavoritesEndToEndAndExport,
  testOverlaySuspensionAndNavigationIsolation,
  testHttp429StopsAndPreservesItems
].forEach((test) => test());

console.log("integration: 3 suites passed");
