import { test, after } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { unzipSync, strFromU8 } from "fflate";
import { state, posts } from "./ui-fixture.mjs";
const { window } = parseHTML(
  '<html><body><div id="app"></div><div id="toast"></div></body></html>',
);
const { document } = window;
// DOM simulation only: dialogs, navigation and clipboard use explicit test stubs.
const originalMatches = window.HTMLElement.prototype.matches;
window.HTMLElement.prototype.matches = function (selector) {
  return selector === ":modal"
    ? this.hasAttribute("data-modal")
    : originalMatches.call(this, selector);
};
window.HTMLElement.prototype.showModal = function () {
  this.setAttribute("open", "");
  this.setAttribute("data-modal", "");
};
window.HTMLElement.prototype.close = function () {
  this.removeAttribute("open");
  this.removeAttribute("data-modal");
};
window.HTMLElement.prototype.reportValidity = () => true;
let copied = "",
  navigated = "",
  confirmResult = true;
// History stub for the PWA back-button layers: a minimal entry stack.
// It models a real browser: assigning location.hash pushes a new entry
// (so view navigations are entries, like in a real browser), pushState
// records the current hash with the entry, and back() is async — it steps
// to the previous entry on the next task, dispatches popstate (with that
// entry's state), and only changes the hash — and fires hashchange — when
// the landed entry's hash differs. back() writes the backing field
// directly so stepping back never records a spurious new entry.
// (Synchronous back() would interleave with the app's own syncLayers and
// mis-model the real sequencing.)
const historyEntries = [{ hash: "#history", state: null }];
let historyIndex = 0;
const location = {
  _hash: "#history",
  get hash() {
    return this._hash;
  },
  set hash(value) {
    if (value === this._hash) return;
    this._hash = value;
    historyEntries.splice(historyIndex + 1);
    historyEntries.push({ hash: value, state: null });
    historyIndex = historyEntries.length - 1;
  },
  search: "",
  reload() {},
  assign(value) {
    navigated = value;
  },
};
const nativeFetch = globalThis.fetch;
Object.assign(globalThis, {
  window,
  document,
  location,
  localStorage: { getItem: () => "seen", setItem() {} },
  CSS: { escape: (value) => value },
  confirm: () => confirmResult,
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    onLine: true,
    clipboard: {
      writeText: async (text) => {
        copied = text;
      },
    },
  },
});
globalThis.fetch = async (path) => {
  if (path === "/version.json")
    return {
      ok: true,
      json: async () => ({ build: state.versionBuild || "seen" }),
    };
  assert.match(path, /^\/api\/buffer\/media\//);
  return new Response("synthetic image", {
    headers: { "content-type": "image/png" },
  });
};
const saved = [];
URL.createObjectURL = (blob) => {
  saved.push(blob);
  return "blob:fixture";
};
URL.revokeObjectURL = () => {};
// window.open stub: records opened URLs; openResult controls the return
// value — {} for a successful open, null for a browser-blocked tab.
let opened = [],
  openResult = {};
window.open = (url) => {
  opened.push(url);
  return openResult;
};
const historyStub = {
  get state() {
    return historyEntries[historyIndex].state;
  },
  get length() {
    return historyEntries.length;
  },
  pushState(state) {
    historyEntries.splice(historyIndex + 1);
    historyEntries.push({ hash: location.hash, state });
    historyIndex = historyEntries.length - 1;
  },
  replaceState(state) {
    historyEntries[historyIndex] = {
      ...historyEntries[historyIndex],
      state,
    };
  },
  back() {
    setTimeout(() => {
      if (historyIndex === 0) return;
      historyIndex -= 1;
      const entry = historyEntries[historyIndex];
      const pop = new window.Event("popstate");
      pop.state = entry.state;
      window.dispatchEvent(pop);
      if (location._hash !== entry.hash) {
        location._hash = entry.hash;
        window.dispatchEvent(new window.Event("hashchange"));
      }
    }, 0);
  },
};
globalThis.history = historyStub;
try {
  Object.defineProperty(window, "history", {
    value: historyStub,
    configurable: true,
  });
} catch {
  window.history = historyStub;
}
// Drive a view change the way the app's own navigation does. The
// location.hash setter records the view entry in the stub stack, exactly
// like a real browser pushing an entry on a hash change.
const goTo = (hash) => {
  location.hash = hash;
  window.dispatchEvent(new window.Event("hashchange"));
};
// Drain any queued history back-steps from earlier tests. A programmatic
// layer close queues one async back-step, and a test that closed a layer
// can leave that step pending when the next test starts; draining keeps
// this test's own back-steps landing where it expects.
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const click = (selector) => {
  const element = document.querySelector(selector);
  assert.ok(element, selector);
  element.dispatchEvent(new window.Event("click", { bubbles: true }));
};
const input = (element, value) => {
  element.value = value;
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
};
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("DOM fixture did not settle");
}
const { applyTheme, maybeShowGuideHint } = await import("../src/main.ts");
await until(
  () =>
    document.querySelectorAll(".campaign-card").length === 3 &&
    document.querySelector('[data-action="sync-history"]')?.disabled !== true,
);
after(() => {
  globalThis.fetch = nativeFetch;
});
test("campaign DOM keeps exact caption/media/version through tabs, next/previous and reordered refresh", async () => {
  const card = document.querySelector(".campaign-card"),
    key = card.querySelector('[data-action="campaign-next"]').dataset.id;
  const version = card.querySelectorAll('[data-action="campaign-select"]')[2]
    .dataset.version;
  const byKey = (suffix) => `[data-id="${key}"]${suffix}`;
  click(byKey(`[data-version="${version}"]`));
  const selected = posts.find((p) => p.id === version);
  assert.equal(
    document.querySelector(".campaign-card .post-text").textContent,
    selected.text,
  );
  assert.ok(
    document.querySelector(
      `.campaign-card input[data-media-post="${version}"]`,
    ),
  );
  click(byKey('[data-action="campaign-next"]'));
  assert.equal(
    document.querySelector(".campaign-card .post-text").textContent,
    posts.find((p) => p.id === "post-2-0").text,
  );
  click(byKey('[data-action="campaign-prev"]'));
  assert.equal(
    document.querySelector(".campaign-card .post-text").textContent,
    selected.text,
  );
  state.reverse = true;
  click('[data-action="sync-history"]');
  await until(
    () =>
      state.calls.filter(
        (c) => c.path === "/api/buffer/sync" && c.body?.mode === "history",
      ).length === 2 &&
      document.querySelector('[data-action="sync-history"]')?.disabled !== true,
  );
  assert.equal(
    document.querySelector(".campaign-card .post-text").textContent,
    selected.text,
  );
  click(`.campaign-card [data-action="batch-post"]`);
  assert.equal(
    document.querySelector("#batch-dialog textarea").value,
    selected.text,
  );
  const attachment = document.querySelector(
    "#batch-dialog input[data-media-key]",
  );
  attachment.checked = false;
  attachment.dispatchEvent(new window.Event("change", { bubbles: true }));
  input(
    document.querySelector("#batch-dialog textarea"),
    "Edited destination caption",
  );
  click('#batch-dialog [data-action="batch-copy"]');
  await until(() => copied === "Edited destination caption");
  click('#batch-dialog [data-action="refresh-source"]');
  await until(
    () =>
      state.calls.some((c) => c.path === "/api/buffer/post") &&
      document.querySelector('#batch-dialog [data-action="batch-save"]')
        ?.disabled === false,
  );
  assert.equal(
    document.querySelector("#batch-dialog textarea").value,
    "Edited destination caption",
  );
  // A successful source refresh resets media selection to the latest attachment list.
  const second = document.querySelectorAll(
    "#batch-dialog input[data-media-key]",
  )[1];
  second.checked = false;
  second.dispatchEvent(new window.Event("change", { bubbles: true }));
  confirmResult = false;
  click('#batch-dialog [data-action="batch-close"]');
  assert.ok(document.querySelector("#batch-dialog"));
  confirmResult = true;
  click('#batch-dialog [data-action="batch-save"]');
  await until(
    () =>
      state.workspace.tasks.length === 2 &&
      !document.querySelector("#batch-dialog"),
  );
  // One task per selected destination (both fixture destinations are
  // pre-selected by the batch dialog).
  assert.deepEqual(
    state.workspace.tasks.map((t) => t.destinationId).sort(),
    ["reddit", "threads"],
  );
  const task = state.workspace.tasks[0];
  assert.equal(task.text, "Edited destination caption");
  assert.equal(task.sourcePostId, selected.id);
  assert.equal(task.sourceChannelId, selected.channelId);
  assert.deepEqual(task.sourceAssetKeys, [selected.assets[0].key]);
  assert.equal(task.state, "pending");
});
test("campaign ZIP manifest associates each original caption with its own attachments", async () => {
  click('.campaign-card [data-action="download-campaign"]');
  await until(() => saved.length === 1);
  const zip = unzipSync(new Uint8Array(await saved[0].arrayBuffer())),
    manifest = JSON.parse(strFromU8(zip["captions-and-media.json"]));
  assert.equal(manifest.length, 6);
  for (const item of manifest) {
    const post = posts.find((p) => p.id === item.postId);
    assert.equal(item.caption, post.text);
    assert.equal(item.channelId, post.channelId);
    assert.ok(zip[item.file]);
  }
});
test("manual completion requires explicit confirmation; saved source reloads and drafts have no stale media", async () => {
  const task = state.workspace.tasks[0];
  const byId = () => state.workspace.tasks.find((t) => t.id === task.id);
  click(`[data-action="open-task"][data-id="${task.id}"]`);
  await until(() =>
    document.querySelector("#manual-dialog input[data-media-post]"),
  );
  assert.equal(
    document.querySelectorAll("#manual-dialog input[data-media-key]:checked")
      .length,
    1,
  );
  click('#manual-dialog [data-action="complete-task"]');
  await until(() =>
    document
      .querySelector("#manual-dialog .notice")
      ?.textContent.includes("Confirm you published"),
  );
  assert.equal(byId().state, "pending");
  document.querySelector("#manual-confirm").checked = true;
  click('#manual-dialog [data-action="complete-task"]');
  await until(() => byId().state === "complete");
  click('#manual-dialog [data-action="close-prepare"]');
  location.hash = "#composer";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="prepare-draft"][data-id="draft"]');
  assert.equal(
    document.querySelector("#manual-dialog input[data-media-post]"),
    null,
  );
  assert.equal(
    document.querySelector("#manual-dialog textarea").value,
    "Draft without media",
  );
});
test("guide is seven pages with next/back/dots, Got it on the last page, and opens on the current view's page", async () => {
  // The previous test leaves a manual dialog open; the guide is correctly
  // suppressed while it is open, so close it before opening the guide.
  if (document.querySelector("#manual-dialog"))
    click('#manual-dialog [data-action="close-prepare"]');
  location.hash = "#today";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="coach-open"]');
  let card = document.querySelector(".coach-card");
  assert.ok(card, "guide card opens");
  assert.match(card.getAttribute("aria-label"), /page 2 of 7/);
  assert.match(card.querySelector("h2").textContent, /Mission Control/);
  assert.equal(document.querySelectorAll(".coach-dot").length, 7);
  click('[data-action="coach-back"]');
  card = document.querySelector(".coach-card");
  assert.match(card.getAttribute("aria-label"), /page 1 of 7/);
  assert.match(card.querySelector("h2").textContent, /Welcome to GhostPost/);
  assert.match(card.querySelector(".coach-tip").textContent, /Nothing here publishes for you/);
  assert.equal(
    document.querySelector('[data-action="coach-back"]').disabled,
    true,
  );
  click('[data-action="coach-page"][data-id="6"]');
  card = document.querySelector(".coach-card");
  assert.match(card.getAttribute("aria-label"), /page 7 of 7/);
  assert.match(card.querySelector("h2").textContent, /Shortcuts/);
  assert.match(
    document.querySelector(".coach-footer [data-action='coach-dismiss']")
      .textContent,
    /Got it/,
  );
  click(".coach-footer [data-action='coach-dismiss']");
  assert.equal(document.querySelector(".coach-card"), null);
});
test("guide closes on Escape and moves pages with arrow keys", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="coach-open"]');
  assert.match(
    document.querySelector(".coach-card").getAttribute("aria-label"),
    /page 3 of 7/,
  );
  const key = (k) => {
    const e = new window.Event("keydown", { bubbles: true, cancelable: true });
    e.key = k;
    document.querySelector(".coach-card").dispatchEvent(e);
  };
  key("ArrowRight");
  assert.match(
    document.querySelector(".coach-card").getAttribute("aria-label"),
    /page 4 of 7/,
  );
  key("ArrowLeft");
  assert.match(
    document.querySelector(".coach-card").getAttribute("aria-label"),
    /page 3 of 7/,
  );
  key("Escape");
  assert.equal(document.querySelector(".coach-card"), null);
});
test("guide requested while a task dialog is open waits until the dialog closes", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  click('.campaign-card [data-action="batch-post"]');
  assert.ok(document.querySelector("#batch-dialog"), "batch dialog open");
  click('[data-action="coach-open"]');
  assert.equal(document.querySelector(".coach-card"), null);
  assert.match(
    document.querySelector("#toast").textContent,
    /when the task editor closes/,
  );
  click('#batch-dialog [data-action="batch-close"]');
  const card = document.querySelector(".coach-card");
  assert.ok(card, "guide auto-opens after the dialog closes");
  assert.match(card.getAttribute("aria-label"), /page 3 of 7/);
  click('[data-action="coach-dismiss"]');
  assert.equal(document.querySelector(".coach-card"), null);
});
test("BUFFER is the middle top option, Schedule is second, and the dock is the five-button original", async () => {
  location.hash = "#today";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.equal(
    document.querySelector('nav [data-action="new"]'),
    null,
    "broken New Post top option is gone",
  );
  const navLabels = [...document.querySelectorAll("nav a")].map(
    (a) => a.textContent,
  );
  assert.deepEqual(
    navLabels,
    ["Workshop", "Schedule", "BUFFER", "History", "Settings"],
    "Schedule is second, BUFFER sits in the middle of the top bar",
  );
  const scheduleLink = document.querySelector('nav a[href="#schedule"]');
  assert.ok(scheduleLink, "Schedule top option");
  assert.equal(scheduleLink.textContent, "Schedule");
  const bufferLink = document.querySelector('nav a[href="#buffer"]');
  assert.ok(bufferLink, "BUFFER top option");
  assert.ok(
    bufferLink.classList.contains("buffer-nav"),
    "BUFFER is the green nav option",
  );
  location.hash = "#workshop";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(document.querySelector("#workshop-form"), "workshop page");
  location.hash = "#buffer";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(
    document.querySelector(".buffer-card"),
    "BUFFER page shows full post cards",
  );
  const dockButtons = document.querySelectorAll(".smart-dock [data-action]");
  assert.equal(dockButtons.length, 5);
  assert.deepEqual(
    [...dockButtons].map((b) => b.dataset.action),
    ["today", "next-buffer", "new", "sync", "coach-open"],
  );
  assert.ok(
    document.querySelector('.smart-dock [data-action="today"]'),
    "Home is back on the dock",
  );
  const draftDock = document.querySelector('.smart-dock [data-action="new"]');
  assert.ok(draftDock, "Draft is back on the dock");
  assert.match(draftDock.textContent, /Draft/);
});
test("queue bulk selection copies captions, adds drafts, downloads media and saves manual tasks", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="bulk-select-all"]');
  let bar = document.querySelector(".selection-bar");
  assert.ok(bar, "selection bar");
  assert.match(bar.textContent, /9 selected/);
  click('[data-action="bulk-copy"]');
  await until(() => copied.includes("Campaign 0"));
  assert.ok(copied.includes("Campaign 2"), "all captions joined");
  const draftsBefore = state.workspace.drafts.length;
  click('[data-action="bulk-drafts"]');
  await until(() => state.workspace.drafts.length === draftsBefore + 9);
  const fromBuffer = state.workspace.drafts.filter((d) => d.sourcePostId);
  assert.equal(fromBuffer.length, 9);
  assert.equal(
    fromBuffer[0].contentRef,
    "buffer:" + fromBuffer[0].sourcePostId,
  );
  assert.deepEqual(fromBuffer[0].sourceAssetKeys, ["asset000", "asset001"]);
  assert.equal(document.querySelector(".selection-bar"), null);
  click('[data-action="bulk-select-all"]');
  const tasksBefore = state.workspace.tasks.length;
  click('[data-action="bulk-tasks"]');
  // 9 posts × 2 destinations: the handler reports 18. One pair is a
  // dedupe — the campaign test already saved a pending Threads task for
  // one post, so that pair updates in place instead of adding a row.
  await until(() =>
    document
      .querySelector("#toast")
      ?.textContent.includes("Saved 18 manual tasks"),
  );
  assert.equal(state.workspace.tasks.length, tasksBefore + 17);
  for (const post of posts) {
    for (const destId of ["reddit", "threads"]) {
      assert.ok(
        state.workspace.tasks.some(
          (t) =>
            t.contentRef === "buffer:" + post.id &&
            t.destinationId === destId &&
            t.state === "pending",
        ),
        `pending task for ${post.id} → ${destId}`,
      );
    }
  }
  assert.equal(document.querySelector(".selection-bar"), null);
  click('[data-action="bulk-select-all"]');
  const savedBefore = saved.length;
  click('[data-action="bulk-download"]');
  await until(() => saved.length === savedBefore + 1);
  const zip = unzipSync(new Uint8Array(await saved[saved.length - 1].arrayBuffer()));
  const manifest = JSON.parse(strFromU8(zip["captions-and-media.json"]));
  // 17, not 18: the earlier campaign test deselected one attachment of one
  // post, and bulk download respects the per-post media selection.
  assert.equal(manifest.length, 17);
  for (const item of manifest) {
    const post = posts.find((p) => p.id === item.postId);
    assert.equal(item.caption, post.text);
    assert.ok(zip[item.file]);
  }
  click('[data-action="bulk-clear"]');
  assert.equal(document.querySelector(".selection-bar"), null);
});
test("bulk prepare walks each selected post through the batch dialog", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  const box = document.querySelector("input[data-queue-select-group]");
  assert.ok(box, "campaign group checkbox");
  box.checked = true;
  box.dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.match(
    document.querySelector(".selection-bar").textContent,
    /3 selected/,
  );
  click('[data-action="bulk-prepare"]');
  const tasksBefore = state.workspace.tasks.length;
  for (let n = 1; n <= 3; n++) {
    assert.ok(
      document.querySelector("#batch-dialog"),
      `batch dialog ${n} opens`,
    );
    assert.match(
      document.querySelector("#batch-dialog").textContent,
      new RegExp(`Bulk prepare: post ${n} of 3`),
    );
    click('#batch-dialog [data-action="batch-save"]');
    if (n < 3) {
      await until(() =>
        document
          .querySelector("#batch-dialog")
          ?.textContent.includes(`Bulk prepare: post ${n + 1} of 3`),
      );
    }
  }
  await until(() => !document.querySelector("#batch-dialog"));
  assert.match(
    document.querySelector("#toast").textContent,
    /Bulk prepare finished: all 3 prepared/,
  );
  // The earlier bulk-tasks step already saved pending tasks for these same
  // posts × Reddit, so re-preparing updates them instead of duplicating.
  assert.equal(state.workspace.tasks.length, tasksBefore);
  for (const id of ["post-0-0", "post-0-1", "post-0-2"])
    assert.ok(
      state.workspace.tasks.some((t) => t.contentRef === "buffer:" + id),
      id + " task exists",
    );
});
test("batch open copies the caption before opening the prefilled composer", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  click('.campaign-card [data-action="batch-post"]');
  assert.ok(document.querySelector("#batch-dialog"), "batch dialog open");
  const caption = document.querySelector("#batch-dialog textarea").value;
  assert.ok(caption.length > 0, "caption present");
  assert.equal(
    document.querySelector('#batch-dialog [data-action="batch-open"]')
      .textContent,
    "Open prefilled composer ↗",
  );
  opened = [];
  openResult = {};
  copied = "";
  click('#batch-dialog [data-action="batch-open"]');
  await until(() => copied === caption);
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^https:\/\/www\.reddit\.com\/submit\?/);
  assert.match(decodeURIComponent(opened[0]), /selftext=true/);
  assert.match(
    document.querySelector("#toast").textContent,
    /Caption copied — paste it in the composer/,
  );
  click('#batch-dialog [data-action="batch-close"]');
});
test("blocked tabs are named in the toast and rendered as plain links", async () => {
  click('.campaign-card [data-action="batch-post"]');
  assert.ok(document.querySelector("#batch-dialog"), "batch dialog open");
  opened = [];
  openResult = null;
  click('#batch-dialog [data-action="batch-open-all"]');
  assert.equal(opened.length, 2);
  assert.match(
    document.querySelector("#toast").textContent,
    /2 tabs were blocked — allow pop-ups for ghostpost\.planet-x\.co/,
  );
  const blockedLink = document.querySelector(
    '#batch-dialog .notice a[href^="https://www.reddit.com/submit"]',
  );
  assert.ok(blockedLink, "blocked destination rendered as a link");
  assert.match(blockedLink.textContent, /Fixture Reddit/);
  const threadsLink = document.querySelector(
    '#batch-dialog .notice a[href^="https://www.threads.com/intent/post"]',
  );
  assert.ok(threadsLink, "second blocked destination rendered as a link");
  assert.match(threadsLink.textContent, /Fixture Threads/);
  openResult = {};
  click('#batch-dialog [data-action="batch-close"]');
  assert.equal(document.querySelector("#batch-dialog"), null);
});
test("per-destination Copy marks the destination copied in memory", async () => {
  click('.campaign-card [data-action="batch-post"]');
  assert.equal(document.querySelector(".copied-mark"), null);
  click('#batch-dialog [data-action="batch-copy"]');
  await until(() => document.querySelector(".copied-mark"));
  assert.match(
    document.querySelector(".copied-mark").textContent,
    /✓ Copied/,
  );
  click('#batch-dialog [data-action="batch-close"]');
});
test("copy-all joins every selected caption with a destination separator", async () => {
  click('.campaign-card [data-action="batch-post"]');
  const caption = document.querySelector("#batch-dialog textarea").value;
  copied = "";
  click('#batch-dialog [data-action="batch-copy-all"]');
  await until(() => copied.includes("--- Fixture Reddit ---"));
  assert.ok(copied.includes("--- Fixture Threads ---"));
  assert.ok(copied.includes(caption), "joined text carries the caption");
  await until(() => document.querySelector(".copied-mark"));
  assert.match(
    document.querySelector("#toast").textContent,
    /Copied 2 captions/,
  );
  click('#batch-dialog [data-action="batch-close"]');
});
test("prepare dialog is a multi-destination checklist: checking two opens both prefilled composers", async () => {
  location.hash = "#composer";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="prepare-draft"][data-id="draft"]');
  assert.ok(document.querySelector("#manual-dialog"), "manual dialog open");
  assert.ok(
    document.querySelector("#manual-dialog .dest-checklist"),
    "checklist, not a single-select listbox",
  );
  assert.equal(
    document.querySelector("#manual-dialog .dest-listbox"),
    null,
  );
  const check = (id) => {
    const box = document.querySelector(
      `#manual-dialog [data-prepare-dest="${id}"]`,
    );
    assert.ok(box, id);
    box.checked = true;
    box.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  check("reddit");
  check("threads");
  const openButton = document.querySelector(
    '#manual-dialog [data-action="prepare-open"]',
  );
  assert.ok(openButton, "prepare open button");
  assert.equal(openButton.textContent, "Open 2 selected ↗");
  opened = [];
  openResult = {};
  copied = "";
  click('#manual-dialog [data-action="prepare-open"]');
  await until(() => copied === "Draft without media");
  assert.equal(opened.length, 2);
  assert.match(opened[0], /^https:\/\/www\.reddit\.com\/submit\?/);
  assert.match(opened[1], /^https:\/\/www\.threads\.com\/intent\/post\?/);
  assert.match(
    document.querySelector("#toast").textContent,
    /Opened 2 destinations/,
  );
  click('#manual-dialog [data-action="close-prepare"]');
});
test("settings destination rows and the prepare dialog show brand icons; the platform list includes LinkedIn and Pinterest", async () => {
  location.hash = "#settings";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(
    document.querySelector(".destination .dest-icon svg"),
    "destination row icon",
  );
  const options = [
    ...document.querySelectorAll(
      '#destination-form select[name="platform"] option',
    ),
  ].map((o) => o.textContent);
  assert.ok(options.includes("LinkedIn"));
  assert.ok(options.includes("Pinterest"));
  location.hash = "#composer";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="prepare-draft"][data-id="draft"]');
  assert.ok(
    document.querySelector("#manual-dialog .dest-checklist"),
    "prepare checklist",
  );
  assert.ok(
    document.querySelector(
      "#manual-dialog .dest-option .dest-icon svg",
    ),
    "prepare option icon",
  );
  assert.equal(document.querySelector("#manual-dialog select"), null);
  const box = document.querySelector(
    '#manual-dialog [data-prepare-dest="reddit"]',
  );
  box.checked = true;
  box.dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.ok(
    document
      .querySelector("#manual-dialog .dest-option.selected")
      .textContent.includes("Fixture Reddit"),
    "checked destination is marked selected",
  );
  // Leave the dialog open: the next test closes it as its first step.
});
test("prepare save creates one manual task per checked destination", async () => {
  // The previous test leaves the dialog open with Reddit checked.
  assert.ok(document.querySelector("#manual-dialog"), "manual dialog open");
  const box = document.querySelector(
    '#manual-dialog [data-prepare-dest="threads"]',
  );
  assert.ok(box, "threads checkbox");
  box.checked = true;
  box.dispatchEvent(new window.Event("change", { bubbles: true }));
  const tasksBefore = state.workspace.tasks.length;
  document
    .querySelector("#manual-form")
    .dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await until(() => state.workspace.tasks.length === tasksBefore + 2);
  const saved = state.workspace.tasks.slice(-2);
  assert.deepEqual(
    saved.map((t) => t.destinationId).sort(),
    ["reddit", "threads"],
  );
  assert.ok(saved.every((t) => t.text === "Draft without media"));
  assert.match(
    document.querySelector("#toast").textContent,
    /Saved 2 manual tasks/,
  );
  // Leave the dialog open: the next test closes it as its first step.
});
test("workshop ideas start a draft; save, schedule and post-now all designate the post", async () => {
  location.hash = "#workshop";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(
    document.querySelector(".workshop-ghost svg"),
    "workshop ghost companion",
  );
  click('[data-action="workshop-idea"][data-id="Question"]');
  const textarea = document.querySelector("#workshop-form textarea");
  assert.equal(textarea.value, "Quick question for you: ");
  input(
    textarea,
    "Quick question for you: which platform do you actually open first?",
  );
  // Schedule without a date is refused, with a reminder-only note.
  click('[data-action="workshop-schedule"]');
  assert.match(
    document.querySelector("#toast").textContent,
    /Pick a reminder date/,
  );
  const draftsBefore = state.workspace.drafts.length;
  input(
    document.querySelector('#workshop-form input[name="plannedAt"]'),
    "2026-12-05T10:00",
  );
  click('[data-action="workshop-schedule"]');
  await until(() => state.workspace.drafts.length === draftsBefore + 1);
  const scheduled = state.workspace.drafts[state.workspace.drafts.length - 1];
  assert.ok(scheduled.plannedAt, "scheduled draft keeps a planned time");
  assert.match(document.querySelector("#toast").textContent, /reminder/i);
  // The scheduled draft shows in the composer's Scheduled reminders.
  location.hash = "#composer";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(
    document.querySelector(".scheduled-panel"),
    "scheduled reminders section",
  );
  assert.match(
    document.querySelector(".scheduled-panel").textContent,
    /Scheduled ·/,
  );
  // Post now opens the manual prepare flow from the workshop text.
  location.hash = "#workshop";
  window.dispatchEvent(new window.Event("hashchange"));
  input(
    document.querySelector("#workshop-form textarea"),
    "Workshop post-now check",
  );
  click('[data-action="workshop-post-now"]');
  assert.ok(document.querySelector("#manual-dialog"), "prepare dialog opens");
  assert.equal(
    document.querySelector("#manual-dialog textarea").value,
    "Workshop post-now check",
  );
  click('#manual-dialog [data-action="close-prepare"]');
});
test("in-app back button appears off home and walks back to home", async () => {
  await settle();
  goTo("#today");
  assert.equal(
    document.querySelector(".app-back"),
    null,
    "no back button on home with nothing open",
  );
  // Settings, not Buffer: the Schedule test can leave a day filter active,
  // and Buffer honours it (an empty grid is the honest result, not a
  // navigation failure). This test is about the walk home, not the filter.
  goTo("#settings");
  assert.ok(document.querySelector(".app-back"), "back button off home");
  assert.ok(document.querySelector("#install-panel"), "settings page");
  click(".app-back");
  await until(() => location.hash === "#today");
  assert.ok(document.querySelector(".hero-ghost"), "home view again");
  assert.equal(
    document.querySelector(".app-back"),
    null,
    "back button hides on home",
  );
});
test("system back to a hash-less URL returns to the home view", async () => {
  await settle();
  goTo("#settings");
  assert.ok(document.querySelector(".app-back"), "back button off home");
  // The entry before the first in-app view has no hash (the user landed
  // on /), so a real back-step lands on an empty hash — and the view must
  // follow it home instead of staying on the previous page.
  location.hash = "";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(document.querySelector(".hero-ghost"), "home view again");
  assert.equal(
    document.querySelector(".app-back"),
    null,
    "back button hides on home",
  );
});
test("in-app back button closes the prepare dialog first", async () => {
  await settle();
  goTo("#composer");
  click('[data-action="prepare-draft"][data-id="draft"]');
  assert.ok(document.querySelector("#manual-dialog"), "prepare dialog open");
  assert.ok(
    document.querySelector(".app-back"),
    "back button with a dialog open",
  );
  click(".app-back");
  assert.equal(
    document.querySelector("#manual-dialog"),
    null,
    "dialog closes on back",
  );
  assert.equal(location.hash, "#composer", "stays on the same view");
});
test("system back closes the guide first and stays on the same view", async () => {
  await settle();
  goTo("#queue");
  click('[data-action="coach-open"]');
  assert.ok(document.querySelector(".coach-card"), "guide open");
  assert.ok(document.querySelector(".app-back"), "back button with guide open");
  historyStub.back();
  await until(() => document.querySelector(".coach-card") === null);
  assert.equal(location.hash, "#queue", "still on the queue view");
  assert.ok(
    document.querySelector(".campaign-card"),
    "queue content still there",
  );
});
test("in-app back button closes the guide", async () => {
  goTo("#today");
  click('[data-action="coach-open"]');
  assert.ok(document.querySelector(".coach-card"), "guide open");
  click(".app-back");
  assert.equal(
    document.querySelector(".coach-card"),
    null,
    "guide closes on back",
  );
});
test("BUFFER view shows every loaded post as its own card with media and the three designations", async () => {
  location.hash = "#buffer";
  window.dispatchEvent(new window.Event("hashchange"));
  const cards = document.querySelectorAll(".buffer-card");
  assert.ok(cards.length >= 9, "one card per loaded post");
  const first = cards[0];
  assert.ok(
    first.querySelector(".buffer-card-title"),
    "bold title under the thumbnail, no caption on the card",
  );
  assert.equal(
    first.querySelector(".post-text"),
    null,
    "the homepage list shows copy — the BUFFER page browses by picture",
  );
  assert.match(
    first.querySelector(".buffer-card-title").textContent,
    /Campaign 2/,
    "title is the post's first line",
  );
  assert.ok(document.querySelector(".buffer-grid"), "cards sit in a grid");
  const thumb = first.querySelector(".buffer-thumb img");
  assert.ok(thumb, "card leads with a real thumbnail");
  assert.equal(
    thumb.getAttribute("src"),
    "https://example.invalid/thumb.png",
    "thumbnail loads Buffer's public URL directly, not through the proxy",
  );
  assert.match(
    thumb.getAttribute("data-proxy-src"),
    /^\/api\/buffer\/media\//,
    "the proxy stays as the onerror fallback",
  );
  assert.equal(
    thumb.getAttribute("referrerpolicy"),
    "no-referrer",
    "direct media URL does not leak the workspace referrer",
  );
  const platforms = first.querySelector(".buffer-platforms");
  assert.ok(platforms, "card shows where it was posted");
  for (const service of ["LinkedIn", "Facebook", "Threads"])
    assert.match(platforms.textContent, new RegExp(service), service);
  const analytics = first.querySelector(".buffer-analytics");
  assert.ok(analytics, "analytics sit opposite the platforms");
  assert.match(analytics.textContent, /live/, "sent post shows hours live");
  assert.ok(
    first.querySelector('[data-action="buffer-draft"]'),
    "Save to drafts",
  );
  assert.ok(
    first.querySelector('[data-action="buffer-schedule"]'),
    "Schedule",
  );
  assert.ok(first.querySelector('[data-action="buffer-post-now"]'), "Post now");
  assert.ok(
    first.querySelector("input[data-schedule-at]"),
    "per-card reminder date",
  );
  const before = cards.length;
  input(document.querySelector("#search"), "Campaign 1");
  const filtered = document.querySelectorAll(".buffer-card");
  assert.ok(
    filtered.length > 0 && filtered.length < before,
    "search narrows the cards",
  );
  for (const card of filtered)
    assert.match(
      card.querySelector(".buffer-card-title").textContent,
      /Campaign 1/,
    );
  input(document.querySelector("#search"), "");
});
test("BUFFER video post with no Buffer thumbnail shows the video's own first frame", async () => {
  location.hash = "#buffer";
  window.dispatchEvent(new window.Event("hashchange"));
  const cards = [...document.querySelectorAll(".buffer-card")];
  const videoCard = cards.find((card) =>
    card.querySelector('.buffer-thumb video[data-buffer-thumb]'),
  );
  assert.ok(videoCard, "a video card renders a video thumbnail");
  const video = videoCard.querySelector(".buffer-thumb video");
  assert.equal(
    video.getAttribute("src"),
    "https://example.invalid/clip.mp4",
    "video thumbnail loads Buffer's direct file, not the proxy",
  );
  assert.equal(video.getAttribute("preload"), "metadata");
  assert.ok(video.hasAttribute("muted"), "muted: a still, never autoplay");
  assert.match(
    video.getAttribute("data-proxy-src"),
    /^\/api\/buffer\/media\//,
    "the proxy stays as the onerror fallback",
  );
  assert.ok(
    videoCard.querySelector(".buffer-thumb-play"),
    "▶ Video badge stays on the thumbnail",
  );
  assert.equal(
    videoCard.querySelector(".buffer-thumb-empty"),
    null,
    "no empty tile for a video that has a file",
  );
  // The History/queue gallery uses the direct URL first too.
  location.hash = "#history";
  window.dispatchEvent(new window.Event("hashchange"));
  const galleryImg = document.querySelector(
    '.media-attachment img[data-media-preview]',
  );
  assert.ok(galleryImg, "gallery image renders");
  assert.match(
    galleryImg.getAttribute("src"),
    /^https:\/\/example\.invalid\//,
    "gallery image loads Buffer's direct URL first",
  );
  assert.match(
    galleryImg.getAttribute("data-proxy-src"),
    /^\/api\/buffer\/media\//,
    "gallery image keeps the proxy as its fallback",
  );
});
test("guide never auto-opens: dismiss once and it stays closed across views", async () => {
  // Open it the only way it opens — a tap on Guide.
  click('[data-action="coach-open"]');
  assert.ok(document.querySelector(".coach-card"), "guide opens on tap");
  click('[data-action="coach-dismiss"]');
  assert.equal(document.querySelector(".coach-card"), null, "guide closes");
  for (const view of ["schedule", "history", "workshop", "buffer", "today"]) {
    location.hash = "#" + view;
    window.dispatchEvent(new window.Event("hashchange"));
    assert.equal(
      document.querySelector(".coach-card"),
      null,
      `guide stays closed after moving to ${view}`,
    );
  }
});
test("guide hint bubble shows once on a fresh load and never again after dismissal", async () => {
  const { maybeShowGuideHint } = await import("../src/main.ts");
  const stubStorage = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => {
      stored.set(key, String(value));
    },
    removeItem: (key) => {
      stored.delete(key);
    },
  };
  try {
    maybeShowGuideHint();
    location.hash = "#today";
    window.dispatchEvent(new window.Event("hashchange"));
    const bubble = document.querySelector(".guide-bubble");
    assert.ok(bubble, "hint bubble shows on initial load");
    assert.match(bubble.textContent, /Tap me for hints/);
    // Dismissing the bubble keeps it gone — even if the hint is
    // re-evaluated (a later load) or the user changes views.
    click(".guide-bubble-dismiss");
    assert.equal(document.querySelector(".guide-bubble"), null);
    assert.equal(
      stored.get("ghostpost-guide-hint-v2:dom-user"),
      "seen",
      "dismissal persists",
    );
    maybeShowGuideHint();
    location.hash = "#buffer";
    window.dispatchEvent(new window.Event("hashchange"));
    assert.equal(
      document.querySelector(".guide-bubble"),
      null,
      "bubble never reappears after dismissal",
    );
  } finally {
    globalThis.localStorage = stubStorage;
  }
});
test("profile menu shows name and email, and Update info saves the display name", async () => {
  const menuButton = document.querySelector('[data-action="profile-menu"]');
  assert.ok(menuButton, "account button opens the profile menu");
  assert.equal(menuButton.textContent, "Synthetic");
  click('[data-action="profile-menu"]');
  const menu = document.querySelector(".profile-menu");
  assert.ok(menu, "profile menu opens");
  assert.match(menu.textContent, /Synthetic User/);
  assert.match(menu.textContent, /synthetic@example\.test/);
  // Escape closes the menu.
  const esc = new window.Event("keydown", { bubbles: true, cancelable: true });
  esc.key = "Escape";
  document.dispatchEvent(esc);
  assert.equal(document.querySelector(".profile-menu"), null);
  // Update info goes to the Settings profile panel and saves the name.
  click('[data-action="profile-menu"]');
  click('[data-action="update-info"]');
  assert.equal(location.hash, "settings");
  const panel = document.querySelector("#profile-panel");
  assert.ok(panel, "settings profile panel");
  input(panel.querySelector('input[name="name"]'), "Test Person");
  panel
    .querySelector("#profile-form")
    .dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
  await until(
    () =>
      document.querySelector('[data-action="profile-menu"]')?.textContent ===
      "Test",
  );
  assert.match(
    document.querySelector("#toast").textContent,
    /Display name updated/,
  );
});
test("Schedule page lists GhostPost reminders and Buffer scheduled posts over a calendar, with scheduling on Buffer marked coming soon", async () => {
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const bufferDay = `${ym}-15`;
  const ghostDay = `${ym}-16`;
  // A Buffer post scheduled in Buffer (read path only — the fixture cannot
  // create one through the UI).
  posts.push({
    id: "post-scheduled-test",
    channelId: "channel-0",
    status: "scheduled",
    text: "Scheduled Buffer post",
    dueAt: `${bufferDay}T10:00:00Z`,
    createdAt: "2026-11-13T00:00:00Z",
    assets: [],
  });
  // A GhostPost reminder scheduled through the Workshop form.
  location.hash = "#workshop";
  window.dispatchEvent(new window.Event("hashchange"));
  input(document.querySelector('#workshop-form input[name="title"]'), "Schedule test post");
  input(
    document.querySelector("#workshop-form textarea"),
    "Schedule test post: a reminder for the calendar.",
  );
  input(
    document.querySelector('#workshop-form input[name="plannedAt"]'),
    `${ghostDay}T10:00`,
  );
  click('[data-action="workshop-schedule"]');
  await until(() =>
    state.workspace.drafts.some((d) => d.title === "Schedule test post"),
  );
  // Refresh Buffer so the app picks up the scheduled fixture post.
  location.hash = "#buffer";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="sync"]');
  await until(
    () => document.querySelectorAll(".buffer-card").length === 20,
  );
  // The Schedule page itself.
  location.hash = "#schedule";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(document.querySelector(".schedule-cal-panel"), "calendar panel");
  assert.ok(
    document.querySelector(".coming-soon-sticker"),
    "schedule-on-Buffer is marked coming soon",
  );
  assert.match(
    document.querySelector(".coming-soon").textContent,
    /read-only today/,
    "coming-soon section names the blocker",
  );
  const bufferCell = document.querySelector(`[data-id="${bufferDay}"]`);
  assert.ok(bufferCell, "calendar shows the Buffer day");
  assert.ok(
    bufferCell.querySelector(".dot-buffer"),
    "Buffer day carries its colour",
  );
  const ghostCell = document.querySelector(`[data-id="${ghostDay}"]`);
  assert.ok(ghostCell, "calendar shows the GhostPost day");
  assert.ok(
    ghostCell.querySelector(".dot-ghostpost"),
    "GhostPost day carries its colour",
  );
  assert.match(
    document.querySelector("#main").textContent,
    /Scheduled Buffer post/,
    "Buffer scheduled section lists the post",
  );
  assert.match(
    document.querySelector("#main").textContent,
    /Schedule test post/,
    "GhostPost scheduled section lists the reminder",
  );
  // Picking a day filters both lists to it.
  bufferCell.dispatchEvent(new window.Event("click", { bubbles: true }));
  assert.match(
    document.querySelector("#main").textContent,
    /Scheduled Buffer post/,
  );
  assert.doesNotMatch(
    document.querySelector("#main").textContent,
    /Schedule test post/,
    "the other day's reminder is filtered out",
  );
  // Month navigation moves the calendar.
  const before = document.querySelector(".schedule-cal-panel h2").textContent;
  click('[data-action="schedule-next-month"]');
  assert.notEqual(
    document.querySelector(".schedule-cal-panel h2").textContent,
    before,
    "next month advances the calendar",
  );
});

// Round 7 regression tests: the owner reported all three on desktop
// (Dec 1, 22:44) — garbled hero tip text, the guide bubble detached from
// the Guide button, and a Buffer rate limit blanking the app.
test("hero tip sign is a stable block outside the wandering ghost body", async () => {
  goTo("#today");
  const ghost = document.querySelector(".hero-ghost");
  assert.ok(ghost, "hero ghost wrapper");
  const body = document.querySelector(".hero-ghost-body");
  assert.ok(body, "wandering ghost body");
  assert.ok(body.querySelector("svg"), "ghost svg lives in the body");
  const sign = document.querySelector(".hero-sign");
  assert.ok(sign, "hero sign");
  assert.equal(
    sign.parentElement,
    ghost,
    "sign is a child of the stable wrapper, not the moving body",
  );
  assert.equal(
    body.querySelector(".hero-sign"),
    null,
    "sign does not ride the wander transform",
  );
  const tips = document.querySelectorAll(".hero-sign .hero-tip");
  assert.equal(tips.length, 4);
  assert.equal(
    document.querySelectorAll(".hero-sign .hero-tip-active").length,
    1,
    "exactly one tip shows at a time",
  );
  assert.match(
    tips[1].textContent,
    /One post, every destination — adapt the caption for each room\./,
    "tip reads as one sentence",
  );
  // The garbling was CSS: display:flex with no flex-wrap turned every
  // text run into its own flex item in one non-wrapping row.
  const tipRule = stylesCss.match(/\.hero-tip\s*\{[^}]*\}/)?.[0] || "";
  assert.match(tipRule, /display:\s*block/, "tip is plain block flow");
  assert.doesNotMatch(tipRule, /display:\s*flex/, "tip is not a flex row");
  const wanderRule = stylesCss.match(
    /@media \(min-width: 1181px\)\s*\{[\s\S]*?\.hero-ghost-body\s*\{[^}]*transition:[^}]*\}/,
  );
  assert.ok(wanderRule, "wander transition is on the ghost body");
});
test("guide hint bubble lives inside the dock, above the Guide button", async () => {
  const stubStorage = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => {
      stored.set(key, value);
    },
    removeItem: (key) => {
      stored.delete(key);
    },
  };
  try {
    maybeShowGuideHint();
    goTo("#today");
    const bubble = document.querySelector(".smart-dock .guide-bubble");
    assert.ok(bubble, "bubble is a child of the dock");
    assert.equal(
      document.querySelector("#app > .guide-bubble"),
      null,
      "bubble is not a viewport-fixed sibling",
    );
    assert.ok(
      bubble.querySelector('[data-action="coach-open"]'),
      "bubble opens the guide",
    );
    assert.match(bubble.textContent, /Tap me for hints/);
    const bubbleRule = stylesCss.match(/\.guide-bubble\s*\{[^}]*\}/)?.[0] || "";
    assert.match(bubbleRule, /position:\s*absolute/, "bubble is dock-anchored");
    assert.match(
      bubbleRule,
      /bottom:\s*calc\(100% \+ 12px\)/,
      "bubble sits above the dock",
    );
    assert.doesNotMatch(bubbleRule, /position:\s*fixed/, "not viewport-fixed");
    // Leave the app tidy for later tests: dismiss the hint again.
    click(".guide-bubble-dismiss");
    assert.equal(document.querySelector(".guide-bubble"), null);
  } finally {
    globalThis.localStorage = stubStorage;
  }
});
test("a successful sync caches the last good Buffer data", async () => {
  const stubStorage = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => {
      stored.set(key, value);
    },
    removeItem: (key) => {
      stored.delete(key);
    },
  };
  try {
    goTo("#queue");
    click('#main [data-action="sync-queue"]');
    await until(
      () =>
        document.querySelector('#main [data-action="sync-queue"]')
          ?.disabled !== true,
    );
    const raw = stored.get("ghostpost-buffer-cache-v1:dom-user");
    assert.ok(raw, "cache written after a successful sync");
    const cached = JSON.parse(raw);
    assert.equal(cached.v, 1);
    assert.equal(cached.channels.length, 3);
    assert.ok(cached.queue.length > 0, "cached queue posts");
    assert.ok(cached.history.length > 0, "cached history posts");
    assert.equal(typeof cached.lastSync, "number");
  } finally {
    globalThis.localStorage = stubStorage;
  }
});
test("a 401 sync failure surfaces reconnect, not a rate limit", async () => {
  // Round 8 follow-up: a dead token used to be indistinguishable from
  // any other failure. The app now classifies on the server's error
  // code, so the reconnect prompt appears immediately.
  try {
    state.failSync = true;
    state.failSyncMode = "auth";
    goTo("#buffer");
    click('#main [data-action="sync"]');
    await until(() =>
      document
        .querySelector(".alert")
        ?.textContent.includes("needs reconnecting"),
    );
    assert.doesNotMatch(
      document.querySelector(".alert").textContent,
      /rate limit/i,
      "an auth failure is never labelled a rate limit",
    );
    goTo("#today");
    assert.match(
      document.querySelector(".connection-strip").textContent,
      /Buffer needs reconnecting/,
      "the connection strip offers reconnect at once",
    );
  } finally {
    state.failSync = false;
    state.failSyncMode = "rate";
  }
});
test("a 500 sync failure is not labelled a rate limit", async () => {
  try {
    state.failSync = true;
    state.failSyncMode = "unavailable";
    goTo("#buffer");
    click('#main [data-action="sync"]');
    await until(() =>
      document
        .querySelector(".alert")
        ?.textContent.includes("Buffer sync failed"),
    );
    assert.doesNotMatch(
      document.querySelector(".alert").textContent,
      /rate limit/i,
      "an unavailable Buffer is never labelled a rate limit",
    );
    assert.match(
      document.querySelector(".alert").textContent,
      /Refresh again in a moment/,
    );
  } finally {
    state.failSync = false;
    state.failSyncMode = "rate";
  }
});
test("the server's concurrent-flight refusal is benign, not a sync failure", async () => {
  // The cooldown's "A request is already running" 429 used to fall
  // through as a sync failure. It means another sync is in flight —
  // the data on screen is current.
  try {
    state.failSync = true;
    state.failSyncMode = "cooldown";
    goTo("#buffer");
    const cardsBefore = document.querySelectorAll(".buffer-card").length;
    assert.ok(cardsBefore > 0, "cards loaded before the refused sync");
    const syncCalls = () =>
      state.calls.filter((c) => c.path === "/api/buffer/sync").length;
    const before = syncCalls();
    click('#main [data-action="sync"]');
    await until(() => syncCalls() === before + 3);
    assert.equal(
      document.querySelector(".alert"),
      null,
      "no failure banner for a refused repeat sync",
    );
    assert.equal(
      document.querySelectorAll(".buffer-card").length,
      cardsBefore,
      "cards stay",
    );
  } finally {
    state.failSync = false;
    state.failSyncMode = "rate";
  }
});
test("a rate-limit failure names the reset instead of promising minutes", async () => {
  // Round 8 follow-up: the old wording promised the limit "clears in
  // a few minutes" — false for a spent 24-hour budget. The fixture's
  // 429 carries retryAfterSeconds 7200, so the banner must name it.
  try {
    state.failSync = true;
    state.failSyncMode = "rate";
    goTo("#buffer");
    click('#main [data-action="sync"]');
    await until(() =>
      document
        .querySelector(".alert")
        ?.textContent.includes("last synced posts"),
    );
    assert.match(
      document.querySelector(".alert").textContent,
      /resets in about 2 hours/,
      "Buffer's own reset delay is shown",
    );
    assert.doesNotMatch(
      document.querySelector(".alert").textContent,
      /clears in a few minutes/,
      "the minutes promise is gone",
    );
  } finally {
    state.failSync = false;
    state.failSyncMode = "rate";
  }
});
test("a failed Buffer sync keeps the last good data and goes stale, not blank", async () => {
  // This test runs last before the logout test: the rate-limit backoff
  // it arms (65s) disables the refresh buttons until it expires.
  try {
    goTo("#buffer");
    const cardsBefore = document.querySelectorAll(".buffer-card").length;
    assert.ok(cardsBefore > 0, "cards loaded before the failed sync");
    // A second click while a sync is running does not start another
    // sync: the run() busy guard turns it away.
    goTo("#queue");
    const queueCalls = () =>
      state.calls.filter(
        (c) => c.path === "/api/buffer/sync" && c.body?.mode === "queue",
      ).length;
    const before = queueCalls();
    click('#main [data-action="sync-queue"]');
    click('#main [data-action="sync-queue"]');
    await until(
      () =>
        document.querySelector('#main [data-action="sync-queue"]')
          ?.disabled !== true && queueCalls() === before + 1,
    );
    assert.equal(queueCalls(), before + 1, "one flight, not two");
    // Now fail every mode with Buffer's rate limit.
    state.failSync = true;
    goTo("#buffer");
    click('#main [data-action="sync"]');
    await until(() =>
      document
        .querySelector(".alert")
        ?.textContent.includes("last synced posts"),
    );
    assert.equal(
      document.querySelectorAll(".buffer-card").length,
      cardsBefore,
      "last good cards stay on screen after the failed sync",
    );
    assert.equal(
      document.querySelector(".empty"),
      null,
      "no 'No Buffer posts loaded' empty state for loaded data",
    );
    assert.match(
      document.querySelector(".alert").textContent,
      /Buffer sync failed \(rate limit\) — showing your last synced posts from/,
      "stale notice, not a blank failure",
    );
    const refresh = document.querySelector('#main [data-action="sync"]');
    assert.equal(refresh.disabled, true, "refresh disabled during backoff");
    assert.equal(refresh.textContent, "Sync paused");
  } finally {
    state.failSync = false;
  }
});

test("Connect action posts to the correct route then navigates to the validated Buffer URL; logout clears private UI", async () => {
  if (document.querySelector("#manual-dialog"))
    click('#manual-dialog [data-action="close-prepare"]');
  location.hash = "#settings";
  window.dispatchEvent(new window.Event("hashchange"));
  click('[data-action="connect"]');
  await until(
    () =>
      navigated.startsWith("https://auth.buffer.com/auth?") &&
      document.querySelector('[data-action="signout"]')?.disabled === false,
  );
  assert.ok(state.calls.some((c) => c.path === "/api/buffer/start"));
  click('[data-action="signout"]');
  await until(() => document.querySelector(".signin-banner"));
  assert.equal(document.querySelectorAll(".campaign-card").length, 0);
  assert.equal(document.querySelector("#manual-dialog"), null);
  assert.equal(document.querySelector(".task-card"), null);
  assert.equal(
    document.querySelector("#app").textContent.includes("Campaign 2"),
    false,
  );
});
test("hero ghost carries a rotating tip sign", async () => {
  location.hash = "#today";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.ok(document.querySelector(".hero-ghost svg"), "hero ghost");
  const sign = document.querySelector(".hero-sign");
  assert.ok(sign, "hero sign");
  const tips = document.querySelectorAll(".hero-sign .hero-tip");
  assert.equal(tips.length, 4);
  for (const tip of tips)
    assert.ok(tip.textContent.trim().length > 10, "tip text");
  assert.equal(
    document.querySelectorAll(".hero-sign .hero-tip-active").length,
    1,
    "exactly one tip shows at a time",
  );
  assert.ok(
    document.querySelector(".hero-sign .hero-tip strong"),
    "tip keywords are highlighted",
  );
  const planetTip = document.querySelector(
    '.hero-sign .hero-tip a[href="https://planet-x.co"]',
  );
  assert.ok(planetTip, "fourth tip links to planet-x.co");
  assert.match(planetTip.textContent, /planet-x\.co/);
});
test("guide card shows the ghost and the current page's tip", async () => {
  click('[data-action="coach-open"]');
  const card = document.querySelector(".coach-card");
  assert.ok(card, "guide card opens");
  assert.ok(card.querySelector(".coach-ghost svg"), "guide ghost");
  assert.match(
    card.querySelector(".coach-tip").textContent,
    /Next post/,
  );
  click('[data-action="coach-dismiss"]');
  assert.equal(document.querySelector(".coach-card"), null);
});
test("empty states carry the ghost", async () => {
  location.hash = "#queue";
  window.dispatchEvent(new window.Event("hashchange"));
  const search = document.querySelector("#search");
  assert.ok(search, "queue search");
  if (!document.querySelector(".empty"))
    input(search, "zzz-no-such-post");
  const empty = document.querySelector(".empty");
  assert.ok(empty, "empty state");
  assert.ok(empty.querySelector(".empty-ghost svg"), "empty ghost");
});
test("header carries the Planet X logo linking to the App Lab", async () => {
  const link = document.querySelector(".planetx-link");
  assert.ok(link, "header Planet X link");
  assert.equal(link.getAttribute("href"), "https://www.planet-x.co/apps");
  assert.equal(link.getAttribute("target"), "_blank");
  assert.ok(link.querySelector(".planetx-mark svg"), "traced planet mark");
  assert.match(link.textContent, /planet\.X/);
  assert.match(link.textContent, /App Lab/);
});
test("settings has a Planet X section and an itemized roadmap that is not promises", async () => {
  location.hash = "#settings";
  window.dispatchEvent(new window.Event("hashchange"));
  const panel = document.querySelector(".planetx-panel");
  assert.ok(panel, "Planet X panel");
  assert.ok(panel.querySelector(".planetx-mark svg"), "Planet X mark");
  assert.match(panel.textContent, /independent software studio/);
  const mainLink = panel.querySelector('a[href="https://planet-x.co"]');
  assert.ok(mainLink, "main site link");
  assert.equal(mainLink.getAttribute("target"), "_blank");
  assert.ok(
    panel.querySelector('a[href="https://www.planet-x.co/apps"]'),
    "App Lab link",
  );
  const items = document.querySelectorAll(".roadmap li");
  assert.equal(items.length, 7);
  assert.match(items[0].textContent, /Browser extension for automatic posting/);
  assert.match(
    document.querySelector(".roadmap").parentElement.textContent,
    /not promises and not shipped/,
  );
});
test("theme toggle switches light and dark and persists the choice", async () => {
  const toggle = document.querySelector('[data-action="theme-toggle"]');
  assert.ok(toggle, "header theme toggle");
  assert.equal(
    document.documentElement.getAttribute("data-theme"),
    "dark",
    "dark by default",
  );
  assert.match(
    toggle.innerHTML,
    /M21 12\.8/,
    "dark shows the filled moon",
  );
  click('[data-action="theme-toggle"]');
  assert.equal(document.documentElement.getAttribute("data-theme"), "light");
  assert.match(
    document.querySelector('[data-action="theme-toggle"]').innerHTML,
    /r="5"/,
    "light shows the filled sun",
  );
  assert.match(
    document
      .querySelector('[data-action="theme-toggle"]')
      .getAttribute("aria-label"),
    /dark/,
  );
  click('[data-action="theme-toggle"]');
  assert.equal(document.documentElement.getAttribute("data-theme"), "dark");
  assert.equal(
    document.querySelector(".planetx-link").getAttribute("href"),
    "https://www.planet-x.co/apps",
  );
  // A stale "light" saved under the v1 key must not restore light: that is
  // what the owner saw (the code default is dark, his browser kept coming
  // up light). The v2 key ignores it once and drops the stale value.
  const stubStorage = globalThis.localStorage;
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => {
      stored.set(key, String(value));
    },
    removeItem: (key) => {
      stored.delete(key);
    },
  };
  try {
    globalThis.localStorage.setItem("ghostpost-theme", "light");
    applyTheme();
    assert.equal(
      document.documentElement.getAttribute("data-theme"),
      "dark",
      "stale v1 light value is ignored",
    );
    assert.equal(
      globalThis.localStorage.getItem("ghostpost-theme"),
      null,
      "stale v1 key is dropped",
    );
    click('[data-action="theme-toggle"]');
    assert.equal(document.documentElement.getAttribute("data-theme"), "light");
    assert.equal(
      globalThis.localStorage.getItem("ghostpost-theme-v2"),
      "light",
      "choice persists under the v2 key",
    );
    click('[data-action="theme-toggle"]');
    assert.equal(document.documentElement.getAttribute("data-theme"), "dark");
    assert.equal(
      globalThis.localStorage.getItem("ghostpost-theme-v2"),
      "dark",
    );
  } finally {
    globalThis.localStorage = stubStorage;
    applyTheme();
  }
});

test("settings install panel offers the real install prompt when the browser does", async () => {
  let prompted = false;
  const promptEvent = new window.Event("beforeinstallprompt", {
    bubbles: true,
    cancelable: true,
  });
  promptEvent.prompt = async () => {
    prompted = true;
  };
  promptEvent.userChoice = Promise.resolve({ outcome: "accepted" });
  window.dispatchEvent(promptEvent);
  goTo("#settings");
  const panel = document.querySelector("#install-panel");
  assert.ok(panel, "install panel in settings");
  assert.match(panel.textContent, /Ready to install/);
  const installButton = panel.querySelector('[data-action="install-app"]');
  assert.ok(installButton, "real install button, not a dead one");
  click('#install-panel [data-action="install-app"]');
  await until(() => prompted);
  await until(() =>
    document
      .querySelector("#toast")
      ?.textContent.includes("installing"),
  );
});
test("settings install panel is honest when no install prompt is available", async () => {
  goTo("#settings");
  const panel = document.querySelector("#install-panel");
  assert.ok(panel, "install panel in settings");
  assert.equal(
    panel.querySelector('[data-action="install-app"]'),
    null,
    "no fake install button without a real prompt",
  );
  assert.match(panel.textContent, /browser menu/);
});
test("theme toggle also moves the theme-color meta", async () => {
  const meta = document.querySelector('meta[name="theme-color"]');
  assert.ok(meta, "theme-color meta present");
  goTo("#today");
  click('[data-action="theme-toggle"]');
  assert.equal(
    document.documentElement.getAttribute("data-theme"),
    "light",
  );
  assert.equal(meta.getAttribute("content"), "#f7f1f9");
  click('[data-action="theme-toggle"]');
  assert.equal(
    document.documentElement.getAttribute("data-theme"),
    "dark",
  );
  assert.equal(meta.getAttribute("content"), "#100b18");
});

import { readFileSync } from "node:fs";
const stylesCss = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);

test("a new deploy shows a reload notice; the running build does not", async () => {
  // The localStorage stub returns "seen" for every key and the version
  // stub returns state.versionBuild ("seen" by default), so the boot
  // check stays quiet until a test changes the deployed build.
  assert.equal(
    document.querySelector(".update-alert"),
    null,
    "no update notice on the running build",
  );
  state.versionBuild = "round-8-sha";
  document.dispatchEvent(new window.Event("visibilitychange"));
  await until(() => document.querySelector(".update-alert") !== null);
  assert.match(
    document.querySelector(".update-alert").textContent,
    /new GhostPost version is available/,
  );
  const reloadButton = document.querySelector(
    '.update-alert [data-action="reload-app"]',
  );
  assert.ok(reloadButton, "reload is offered, not forced");
  let reloaded = false;
  location.reload = () => {
    reloaded = true;
  };
  click('.update-alert [data-action="reload-app"]');
  assert.equal(reloaded, true, "reload button reloads the app");
  state.versionBuild = "seen";
});
