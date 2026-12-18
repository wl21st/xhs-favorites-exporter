const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");

const EXTENSION_PATH = path.resolve(__dirname, "..");

function renderFavoritesHtml() {
  const initialState = {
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
  };

  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>XHS Favorites Mock</title></head>
  <body>
    <script>window.__INITIAL_STATE__ = ${JSON.stringify(initialState)};</script>
    <div id="unrelated"><a href="/explore/unrelated-1">Unrelated Note</a></div>
    <div data-xhs-collection="favorites" style="height: 400px; overflow-y: auto;">
      <div style="height: 1200px;">
        <a href="/explore/fav-dom-1">DOM Only First</a>
      </div>
    </div>
  </body>
</html>`;
}

function renderHomepageHtml() {
  const initialState = {
    feed: {
      feeds: [{ id: "home-ssr-1", xsec_token: "home-tok-1", displayTitle: "Home SSR" }]
    }
  };

  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>XHS Home Mock</title></head>
  <body>
    <script>window.__INITIAL_STATE__ = ${JSON.stringify(initialState)};</script>
    <div data-xhs-collection="homepage" style="height: 400px; overflow-y: auto;">
      <div style="height: 800px;"></div>
    </div>
  </body>
</html>`;
}

async function waitForText(locator, expected, timeout = 5000) {
  await locator.waitFor({ state: "attached", timeout });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const text = await locator.textContent();
    if (text === expected) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.strictEqual(await locator.textContent(), expected);
}

async function waitForTextIncludes(locator, fragment, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const text = (await locator.textContent()) || "";
    if (text.includes(fragment)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const actual = (await locator.textContent()) || "";
  assert.ok(actual.includes(fragment), `Expected "${actual}" to include "${fragment}"`);
}

async function run() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-pw-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`
    ]
  });

  let releaseStaleCollect = null;
  let holdNextCollect = false;
  let nextHomefeedStatus = 200;

  await context.route("https://www.xiaohongshu.com/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/user/profile/profile-42") {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: renderFavoritesHtml()
      });
      return;
    }
    if (url.pathname === "/") {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: renderHomepageHtml()
      });
      return;
    }
    if (url.pathname === "/api/sns/web/v2/note/collect/page") {
      if (holdNextCollect) {
        holdNextCollect = false;
        await new Promise((resolve) => {
          releaseStaleCollect = resolve;
        });
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            code: 0,
            data: { has_more: false, notes: [{ id: "stale-fav", xsec_token: "stale" }] }
          })
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            cursor: "c2",
            notes: [
              { id: "fav-dom-1", xsec_token: "xhr-tok-enriched", displayTitle: "Enriched Title" },
              { id: "fav-xhr-2", xsec_token: "xhr-tok-2", displayTitle: "XHR Second" }
            ]
          }
        })
      });
      return;
    }
    if (url.pathname === "/api/sns/web/v1/homefeed") {
      await route.fulfill({
        status: nextHomefeedStatus,
        contentType: "application/json",
        body: JSON.stringify({ code: 0, data: { notes: [{ id: "should-ignore" }] } })
      });
      return;
    }
    await route.abort();
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    const panel = page.locator("#xhs-favorites-exporter-host");
    const mode = panel.locator('[data-role="mode"]');
    const count = panel.locator('[data-role="count"]');
    const tokenMissing = panel.locator('[data-role="token-missing"]');
    const status = panel.locator('[data-role="status"]');
    const startBtn = panel.locator('[data-action="start"]');
    const stopBtn = panel.locator('[data-action="stop"]');
    const exportBtn = panel.locator('[data-action="export"]');

    // Suite 1: Favorites end-to-end (SSR + DOM + XHR + nested scroll + JSON download)
    await page.goto("https://www.xiaohongshu.com/user/profile/profile-42", { waitUntil: "domcontentloaded" });
    await waitForText(mode, "模式：收藏");

    await startBtn.click();
    await waitForText(count, "2");
    await waitForText(tokenMissing, "1");

    await page.evaluate(() => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/sns/web/v2/note/collect/page");
      xhr.send(JSON.stringify({ profile_id: "profile-42", cursor: "c1" }));
    });
    await waitForText(count, "3");
    await waitForText(tokenMissing, "0");

    await page.evaluate(() => {
      const list = document.querySelector('[data-xhs-collection="favorites"]');
      list.scrollTop = list.scrollHeight - list.clientHeight;
    });
    await waitForTextIncludes(status, "已确认没有更多页面", 5000);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportBtn.click()
    ]);
    const downloadPath = await download.path();
    const exported = JSON.parse(fs.readFileSync(downloadPath, "utf8"));
    assert.strictEqual(exported.feed, "favorites");
    assert.strictEqual(exported.total_items, 3);
    assert.strictEqual(exported.missing_token_count, 0);
    const enriched = exported.items.find((item) => item.note_id === "fav-dom-1");
    assert.deepStrictEqual(enriched.sources, ["dom", "xhr"]);
    assert.strictEqual(enriched.xsec_token, "xhr-tok-enriched");

    // Suite 2: Overlay suspension + pushState navigation isolation + stale XHR rejection
    await startBtn.click();
    await page.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.textContent = "Overlay";
      document.body.appendChild(dialog);
    });
    await waitForTextIncludes(status, "详情浮层已打开");

    await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog) {
        dialog.remove();
      }
    });
    await waitForTextIncludes(status, "详情浮层已关闭");

    holdNextCollect = true;
    await page.evaluate(() => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/sns/web/v2/note/collect/page");
      xhr.send(JSON.stringify({ profile_id: "profile-42" }));
    });
    await page.evaluate(() => {
      window.__INITIAL_STATE__ = { feed: { feeds: [{ id: "home-1", xsec_token: "home-tok" }] } };
      history.pushState({}, "", "/");
    });
    await waitForText(mode, "模式：首页");
    await waitForText(count, "0");
    assert.strictEqual(await stopBtn.isDisabled(), true);

    if (releaseStaleCollect) {
      releaseStaleCollect();
    }
    await page.waitForTimeout(200);
    assert.strictEqual(await count.textContent(), "0");
    assert.strictEqual(await mode.textContent(), "模式：首页");

    // Suite 3: HTTP 429 stops collection while preserving exportable records
    nextHomefeedStatus = 429;
    await page.goto("https://www.xiaohongshu.com/", { waitUntil: "domcontentloaded" });
    await waitForText(mode, "模式：首页");
    await startBtn.click();
    await waitForText(count, "1");

    await page.evaluate(() => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/sns/web/v1/homefeed");
      xhr.send(JSON.stringify({ category: "homefeed" }));
    });
    await waitForTextIncludes(status, "429");
    assert.strictEqual(await startBtn.isDisabled(), false);
    assert.strictEqual(await stopBtn.isDisabled(), true);
    assert.strictEqual(await count.textContent(), "1");
    assert.strictEqual(await exportBtn.isDisabled(), false);

    console.log("chromium: 3 suites passed");
  } finally {
    await context.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
