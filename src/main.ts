import {
  campaignGroups,
  campaignKey,
  campaignMinute,
  postTime,
} from "../shared/campaigns";
import {
  mediaPath,
  mediaExtension,
  type MediaAsset,
  type SourceReference,
} from "../shared/media";
import { downloadAssets } from "./downloads";
import { DESTINATIONS, destinationIcon, shareLaunch, variantFor } from "../shared/handoff";
import { api, auth } from "./client";

type Item = SourceReference & {
  id: string;
  title?: string;
  text?: string;
  platform?: string;
  campaign?: string;
  plannedAt?: string;
  name?: string;
  url?: string;
  notes?: string;
  instructions?: string;
  format?: string;
  active?: boolean;
  archived?: boolean;
  state?: string;
  destinationId?: string;
  destinationName?: string;
  destinationUrl?: string;
  contentRef?: string;
  resultUrl?: string;
  completedAt?: number;
  updatedAt?: number;
  createdAt?: number;
};
type Workspace = {
  revision: number;
  drafts: Item[];
  destinations: Item[];
  tasks: Item[];
};
type Channel = {
  id: string;
  name: string;
  service: string;
  avatar: string;
  isDisconnected: boolean;
  isLocked: boolean;
  isQueuePaused: boolean;
  timezone: string;
  canScheduleInBuffer: boolean;
};
type Post = {
  id: string;
  text: string;
  status: string;
  channelId: string;
  dueAt?: string;
  sentAt?: string;
  createdAt: string;
  externalLink?: string;
  contentItemId?: string | null;
  ideaId?: string | null;
  assets?: MediaAsset[];
};
type View =
  | "today"
  | "queue"
  | "composer"
  | "history"
  | "settings"
  | "workshop"
  | "buffer"
  | "schedule";
const app = document.querySelector<HTMLDivElement>("#app")!;
const toastEl = document.querySelector<HTMLDivElement>("#toast")!;
const emptyWorkspace = (): Workspace => ({
  revision: 0,
  drafts: [],
  destinations: [],
  tasks: [],
});
let user: { userId: string; name?: string; email?: string } | null = null;
let ws = emptyWorkspace();
let view: View = "today";
let busy = false;
let booting = true;
let configured = false;
let statusError = "";
let linked = false;
let reconnect = false;
let connectedAt: number | null = null;
let channels: Channel[] = [];
let organizations: { id: string; name: string }[] = [];
let organizationId = "";
let accountId = "";
let queue: Post[] = [];
let history: Post[] = [];
let queueCursor = "";
let historyCursor = "";
let queueLoaded = false;
let historyLoaded = false;
let lastSync: number | null = null;
let syncError = "";
// Buffer sync resilience (round 7): the last good Buffer data is cached in
// localStorage, so a failed sync never blanks the app. On boot the cache
// renders first and the sync refreshes it in the background; a failed
// refresh keeps the cached data with an honest stale notice and an
// automatic retry after the backoff instead of hammering Buffer again.
// The cache is per signed-in user; it is cleared on disconnect and when
// the organization is switched (a different org's data must not be
// restored as this org's). A failed sync never clears it.
const BUFFER_CACHE_KEY = "ghostpost-buffer-cache-v1";
const BUFFER_CACHE_MAX_POSTS = 120;
const RATE_LIMIT_BACKOFF_MS = 65000; // Buffer says wait at least a minute
// Auto-retry ladder (round 8): the first retry fires after the 65s button
// pause; a second failure waits 5 minutes instead of hammering a hot limit.
// Round 8 follow-up: after those two, a limit that is still hot gets a
// slow cadence — one retry every 15 minutes, up to 8 times (~2 hours).
// A spent 24-hour budget does not clear in "a few minutes", and the app
// must not go quiet while the owner watches it fail. After the slow
// retries run out, automatic retries stop and the Refresh button (free
// again after the 65s pause) is the way back in.
const RETRY_DELAYS_MS = [65000, 300000];
const SLOW_RETRY_DELAY_MS = 900000;
const SLOW_RETRY_MAX = 8;
const SYNC_RETRY_MAX = RETRY_DELAYS_MS.length + SLOW_RETRY_MAX;
let syncBackoffUntil = 0;
let syncRetryTimer: ReturnType<typeof setTimeout> | undefined;
let syncRetryCount = 0;
// Bumped on every fully successful refreshBuffer: a retry scheduled before
// that success is pointless and must not run.
let syncEpoch = 0;
const syncFlights = new Map<string, Promise<void>>();
function bufferCacheKey() {
  return BUFFER_CACHE_KEY + ":" + (user?.userId || "guest");
}
function saveBufferCache() {
  try {
    localStorage.setItem(
      bufferCacheKey(),
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        organizationId,
        accountId,
        channels,
        queue: queue.slice(0, BUFFER_CACHE_MAX_POSTS),
        history: history.slice(0, BUFFER_CACHE_MAX_POSTS),
        queueCursor,
        historyCursor,
        lastSync,
      }),
    );
  } catch {
    /* Cache is best-effort: quota or private mode must never break sync. */
  }
}
function restoreBufferCache(): boolean {
  try {
    const raw = localStorage.getItem(bufferCacheKey());
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data || data.v !== 1 || !Array.isArray(data.channels)) return false;
    channels = data.channels || [];
    queue = Array.isArray(data.queue) ? data.queue : [];
    history = Array.isArray(data.history) ? data.history : [];
    queueCursor = data.queueCursor || "";
    historyCursor = data.historyCursor || "";
    if (typeof data.lastSync === "number")
      lastSync = lastSync === null ? data.lastSync : Math.max(lastSync, data.lastSync);
    organizationId = data.organizationId || organizationId;
    accountId = data.accountId || accountId;
    queueLoaded = true;
    historyLoaded = true;
    return true;
  } catch {
    return false;
  }
}
function clearBufferCache() {
  try {
    localStorage.removeItem(bufferCacheKey());
  } catch {
    /* Optional cache. */
  }
}
function syncBackedOff() {
  return Date.now() < syncBackoffUntil;
}
function scheduleSyncRetry(
  delayMs: number,
  retryModes?: ("channels" | "queue" | "history")[],
) {
  if (syncRetryTimer) clearTimeout(syncRetryTimer);
  // A successful sync since this retry was armed makes it pointless.
  const epoch = syncEpoch;
  // Cross-tab: the shared cache is written on every successful sync, so a
  // cache saved after this retry was armed means another tab already
  // succeeded — this tab must not spend Buffer calls re-trying.
  const armedAt = Date.now();
  syncRetryTimer = setTimeout(() => {
    syncRetryTimer = undefined;
    if (!linked) return;
    if (epoch !== syncEpoch) return;
    if (recentSharedSync(armedAt)) {
      // Another tab already succeeded: pick up its data instead of
      // spending Buffer calls re-fetching the same posts.
      if (restoreBufferCache()) render();
      return;
    }
    if (busy) {
      scheduleSyncRetry(10000, retryModes);
      return;
    }
    void run(() =>
      refreshBuffer({ onlyModes: retryModes, skipLoadedChannels: true }),
    );
  }, delayMs);
  // A background retry must not hold the process open (tests) or a tab
  // awake for no reason; in a browser this is a no-op guard.
  try {
    (syncRetryTimer as unknown as { unref?: () => void }).unref?.();
  } catch {
    /* No unref in this runtime. */
  }
}
// The Buffer cache is shared across tabs (same origin localStorage) and
// written on every successful sync. True when another tab succeeded after
// `sinceMs` — this tab's own boot sync or retry would only re-spend the
// same Buffer budget for the same data.
function recentSharedSync(sinceMs: number): boolean {
  try {
    const raw = localStorage.getItem(bufferCacheKey());
    if (!raw) return false;
    const savedAt = JSON.parse(raw)?.savedAt;
    return typeof savedAt === "number" && savedAt > sinceMs;
  } catch {
    return false;
  }
}
function armSyncRetry(
  failedModes: ("channels" | "queue" | "history")[],
  retryAfterSeconds = 0,
): boolean {
  syncBackoffUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
  if (syncRetryCount >= SYNC_RETRY_MAX) return false;
  const ladder =
    syncRetryCount < RETRY_DELAYS_MS.length
      ? RETRY_DELAYS_MS[syncRetryCount]
      : SLOW_RETRY_DELAY_MS;
  // Honour Buffer's reset when it is known, but never wait longer than
  // the slow cadence for an auto-retry: a 24-hour reset must not silence
  // the app for a day, and a 30-second reset is already covered by the
  // 65s ladder floor.
  const delay = Math.max(
    ladder,
    Math.min((retryAfterSeconds || 0) * 1000, SLOW_RETRY_DELAY_MS),
  );
  syncRetryCount += 1;
  scheduleSyncRetry(delay, failedModes);
  return true;
}
// Refresh controls are disabled while a rate-limit backoff is running:
// the app retries on its own, and a manual Refresh would only hit the
// limit again.
function refreshDisabled() {
  return busy || !linked || syncBackedOff();
}
function refreshLabel(fallback: string) {
  return syncBackedOff() ? "Sync paused" : busy ? "Refreshing…" : fallback;
}
// Stale notice: true when a sync has failed but good data is on screen.
// The views show the cached data; this is the honest label for it.
function syncStaleNotice() {
  if (!syncError) return "";
  if (!channels.length && !queue.length && !history.length) return "";
  return (
    "Showing posts from " +
    (lastSync ? date(lastSync) : "an earlier sync") +
    " — the last Buffer sync failed" +
    (syncBackedOff() ? ", retrying automatically." : ".")
  );
}
let message = "";
let selectedDay = "";
let scheduleMonth = "";
let channelFilter = "";
let statusFilter = "";
let search = "";
let editor: Item = {
  id: "",
  title: "",
  text: "",
  platform: "general",
  campaign: "",
  plannedAt: "",
};
let dirty = false;
// Workshop scratchpad state — separate from the composer editor so drafting
// an idea never clobbers a draft in progress.
let workshopEditor: Item = {
  id: "",
  title: "",
  text: "",
  platform: "general",
  campaign: "",
  plannedAt: "",
};
let workshopDirty = false;
// Multi-destination selection for the prepare dialog (the single
// destinationId on `prepare` is kept for the per-task completion flow).
let prepareDestinationIds = new Set<string>();
// Profile menu open state (header account dropdown).
let profileMenuOpen = false;
let destinationEditor: Item = {
  id: "",
  name: "",
  platform: "Reddit",
  url: "",
  active: true,
};
let prepare: Item | null = null;
let taskSourcePost: Post | null = null;
let toastTimer: ReturnType<typeof setTimeout>;
let coachVisible = false;
let guidePage = 0;
let coachPending = false;
// One-time "Tap me for hints" bubble above the Guide button. It shows once
// on initial load and never again after dismissal — it is not tied to a view.
let guideHintVisible = false;
// PWA install prompt — the browser fires beforeinstallprompt once the
// installability criteria are met; the event is held so Settings can show
// a real Install button instead of a fake one. It can only be used once.
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};
let installPromptEvent: BeforeInstallPromptEvent | null = null;
// In-app back navigation — history layers for dialogs and the guide.
// Views already move through the URL hash, so the system back button walks
// views on its own. Dialogs and the guide are overlays, not views: when one
// opens we push a history entry for it, so the system back button closes
// the top layer first instead of leaving the app. The in-app back button
// in the header does the same walk, one step at a time.
// layerStack: open layers, bottom first. layerEntryCurrent: the top
// layer's entry is still the current history entry (a view step after the
// layer opened buries it). programmaticBacks: how many back-steps our own
// programmatic closes have queued — one popstate each, swallowed in turn.
// A single boolean is not enough: several closes can queue before their
// popstates arrive, and only the first would be swallowed while the rest
// would be misread as real back presses closing whatever is open.
// navSteps: view changes since boot (a deep link has none, so its back
// button goes home instead of leaving the app).
let layerStack: string[] = [];
let layerEntryCurrent = false;
let programmaticBacks = 0;
let navSteps = 0;
let queueSelected = new Set<string>();
let bulkPrepareRemaining: Post[] = [];
let bulkPrepareDone = 0;
let bulkPrepareTotal = 0;
let batchPost: Post | null = null;
let batchDirty = false;
let batchSourceId = "";
let expandedCampaigns = new Set<string>();
const selectedCampaignVersion = new Map<string, string>();
const mediaSelected = new Map<string, Set<string>>();
// One media attachment in the History/queue/prepare gallery. Direct Buffer
// URLs first, the authenticated media proxy as the one-shot onerror fallback
// (see the app error listener) — the gallery used to route everything
// through the proxy only, so a fragile proxy chain left cards with broken
// previews even when Buffer's own file was fine. Videos show their first
// frame when Buffer gave no poster; audio loads its direct file.
function mediaAttachment(asset: MediaAsset, post: Post, index: number) {
  const proxy = (thumbnail: boolean) =>
    mediaPath(post.id, asset.key, thumbnail);
  if (asset.mimeType.startsWith("video/")) {
    const direct = asset.source ? escape(asset.source) : "";
    const poster = asset.thumbnail ? escape(asset.thumbnail) : "";
    return `<video controls preload="metadata" ${poster ? `poster="${poster}" ` : ""}src="${direct || escape(proxy(false))}" ${direct ? `data-media-preview data-proxy-src="${escape(proxy(false))}" ` : ""}aria-label="Video attachment ${index + 1}"></video>`;
  }
  if (asset.mimeType.startsWith("audio/")) {
    const direct = asset.source ? escape(asset.source) : "";
    return `<audio controls preload="none" src="${direct || escape(proxy(false))}" aria-label="Audio attachment ${index + 1}"></audio>`;
  }
  if (asset.thumbnail || asset.mimeType.startsWith("image/")) {
    const direct = asset.thumbnail || asset.source;
    if (!direct)
      return `<img loading="lazy" src="${escape(proxy(false))}" alt="Attachment ${index + 1} preview" data-media-preview>`;
    return `<img loading="lazy" src="${escape(direct)}" alt="Attachment ${index + 1} preview" data-media-preview data-proxy-src="${escape(proxy(Boolean(asset.thumbnail)))}">`;
  }
  return "<p>Preview unavailable</p>";
}
function mediaPreview(post: Post) {
  const assets = post.assets || [];
  if (!assets.length)
    return `<div class="campaign-media-empty"><small>No media returned for this platform version.</small></div>`;
  const selected =
    mediaSelected.get(post.id) || new Set(assets.map((a) => a.key));
  return `<section class="media-gallery" aria-label="Media for this platform version"><div class="media-grid">${assets.map((asset, index) => `<figure class="media-attachment"><label class="check"><input type="checkbox" data-media-post="${escape(post.id)}" data-media-key="${escape(asset.key)}" ${selected.has(asset.key) ? "checked" : ""}>Attachment ${index + 1}</label>${mediaAttachment(asset, post, index)}<figcaption>${escape(asset.mimeType)}<div class="actions">${button("Download", "download-asset", `data-id="${escape(post.id)}" data-key="${escape(asset.key)}"`, "subtle")}${link(asset.source, "Open source")}</div></figcaption></figure>`).join("")}</div><div class="actions">${button("Download selected media", "download-selected", `data-id="${escape(post.id)}"`, "subtle")}${button("Refresh source media", "refresh-source", `data-id="${escape(post.id)}"`, "text-button")}</div><small>Downloads use media returned by Buffer. Expired files or source pages may require opening the source link. Up to 50 MB per file or ZIP; downloads do not upload or publish anything.</small></section>`;
}
function visibleGroups() {
  return campaignGroups(filtered(view === "history" ? history : queue));
}
function groupKey(group: Post[]) {
  return organizationId + ":" + campaignKey(group);
}
function campaignCard(group: Post[], selectable = false) {
  if (group.length === 1) return postCard(group[0], selectable);
  const key = groupKey(group);
  const chosen =
    group.find((p) => p.id === selectedCampaignVersion.get(key)) || group[0];
  const index = group.findIndex((p) => p.id === chosen.id);
  const channel = channels.find((c) => c.id === chosen.channelId);
  const minute = campaignMinute(chosen);
  const time =
    minute === null
      ? ""
      : new Date(minute * 60000).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        });
  return `<article class="post-card campaign-card" aria-label="Grouped Buffer campaign with ${group.length} channel versions">
 <div class="campaign-head"><span class="campaign-ghost">${ghost}</span><div><span class="section-label">✕ CAMPAIGN RADAR</span><h3>One moment. ${group.length} voices.</h3><small>${escape(time)} · matching Buffer publish minute</small></div><span class="campaign-count">${group.length}×</span></div>
 <div class="campaign-tabs" role="group" aria-label="Choose the source platform version">${group
   .map((p, i) => {
     const c = channels.find((x) => x.id === p.channelId);
     return button(
       `${escape(c?.service || "Channel")} <small>${escape(c?.name || "")}</small>`,
       "campaign-select",
       `data-id="${escape(key)}" data-version="${escape(p.id)}" aria-pressed="${p.id === chosen.id}" title="Show ${escape(c?.name || c?.service || "channel")} version"`,
       p.id === chosen.id ? "campaign-tab active" : "campaign-tab",
     );
   })
   .join("")}</div>
 <div class="campaign-copy" aria-live="polite"><div class="campaign-copy-head"><strong>${escape(channel?.name || channel?.service || "Buffer version")}</strong><span>${index + 1} / ${group.length}</span></div><p class="post-text">${escape(chosen.text || "Media-only post")}</p>${mediaPreview(chosen)}</div>
 <div class="campaign-actions"><span class="hint">Select a platform to inspect its exact caption and attached media. Equal publish minutes are a strong grouping signal, not an API-confirmed campaign ID.</span><div class="actions">${selectable ? `<label class="check queue-select"><input type="checkbox" data-queue-select-group="${escape(key)}" ${group.every((p) => queueSelected.has(p.id)) ? "checked" : ""} aria-label="Select all ${group.length} versions for bulk actions">Select all ${group.length}</label>` : ""}${button("Download campaign media", "download-campaign", `data-id="${escape(key)}"`, "subtle")}${button("← Previous", "campaign-prev", `data-id="${escape(key)}"`, "subtle")}${button("Next version →", "campaign-next", `data-id="${escape(key)}"`, "subtle")}${button("Prepare this version", "batch-post", `data-id="${escape(chosen.id)}"`, "primary")}</div></div>
 </article>`;
}
function nextCampaignPost() {
  const groups = campaignGroups(queue.filter((p) => (p.text || "").trim()));
  return groups.sort((a, b) => postTime(a[0]) - postTime(b[0]))[0]?.[0] || null;
}
let batchSelected: string[] = [];
let batchText: Record<string, string> = {};
// In-memory only, per batch-dialog open: which destinations had their caption
// copied, and which opens the browser blocked. There is no persisted
// `completed` map on any record; a persistent copied-flag would need a new
// task field in validated() — a small backend addition, not built here.
let copiedDestinations = new Set<string>();
let blockedDestinations: { id: string; name: string; url: string }[] = [];
function startBatch(post: Post) {
  batchPost = post;
  batchDirty = false;
  batchSourceId = post.id;
  copiedDestinations = new Set();
  blockedDestinations = [];
  const dest = active(ws.destinations).filter(
    (d) => d.active !== false && url(d.url),
  );
  batchSelected = dest.map((d) => d.id);
  batchText = Object.fromEntries(
    dest.map((d) => [d.id, variantFor(post.text, d)]),
  );
  coachVisible = false;
  render();
}
function selectedQueuePosts() {
  return queue.filter((p) => queueSelected.has(p.id));
}
function draftTitleFor(post: Post) {
  const first = (post.text || "").split("\n").find((line) => line.trim());
  return (first || "Buffer post").slice(0, 110) || "Buffer post";
}
function advanceBulkPrepare() {
  const next = bulkPrepareRemaining.shift();
  if (next) {
    startBatch(next);
    return;
  }
  const total = bulkPrepareTotal;
  const done = bulkPrepareDone;
  bulkPrepareTotal = 0;
  bulkPrepareDone = 0;
  bulkPrepareRemaining = [];
  toast(
    done === total
      ? `Bulk prepare finished: all ${total} prepared.`
      : `Bulk prepare finished: ${done} of ${total} prepared. The rest were closed without saving.`,
  );
  render();
}
function finishBatchDialog() {
  batchPost = null;
  batchDirty = false;
  copiedDestinations = new Set();
  blockedDestinations = [];
  if (bulkPrepareTotal > 0) advanceBulkPrepare();
}
// Absolute public URL of the first selected image on a post, for Pinterest's
// pin intent (its `media` param). Images only — Pinterest cannot take audio,
// and a video pin is a different flow. Returns "" when there is no selected
// image or no origin (e.g. tests), in which case shareLaunch omits `media`.
// NOTE: the proxy route is auth-gated (requireAuth, Cache-Control: private,
// no-store), so Pinterest's server-side fetch will very likely fail and the
// image will need picking manually — live check still owed.
function firstImageMediaUrl(post: Post | null) {
  if (!post?.assets?.length) return "";
  const selected =
    mediaSelected.get(post.id) || new Set(post.assets.map((a) => a.key));
  const asset = post.assets.find(
    (a) => selected.has(a.key) && a.mimeType.startsWith("image/"),
  );
  if (!asset) return "";
  const origin = location.origin || "";
  return origin ? origin + mediaPath(post.id, asset.key) : "";
}
// shareLaunch throws on an invalid/non-HTTPS URL. The prepare dialog renders
// from user-entered data, so guard it there instead of crashing render().
function launchFor(
  destination: { url?: string; platform?: string },
  caption: string,
  mediaUrl = "",
) {
  try {
    return shareLaunch(destination, caption, mediaUrl);
  } catch {
    return null;
  }
}
function batchPanel() {
  if (!batchPost) return "";
  const dest = active(ws.destinations).filter(
    (d) => d.active !== false && url(d.url),
  );
  return `<dialog id="batch-dialog" aria-labelledby="batch-title"><div class="section-row"><div><span class="section-label">✕ SPECTRAL WORKFLOW</span><h2 id="batch-title">One post. Many destinations.</h2></div>${button("Close", "batch-close", 'aria-label="Close batch workflow"', "subtle")}</div><p class="hint">The selected platform version supplies this caption and media. Edit each destination version. No automatic publishing. Download the media, then attach it yourself at the destination.</p>${bulkPrepareTotal ? `<p class="hint" role="status">Bulk prepare: post ${bulkPrepareDone + 1} of ${bulkPrepareTotal}.</p>` : ""}${message ? `<div class="notice" role="alert">${escape(message)}</div>` : ""}<div class="batch-source"><small>BUFFER SOURCE · ${escape(batchPost.status)}</small><p>${escape((batchPost.text || "").slice(0, 450))}</p>${mediaPreview(batchPost)}</div>${dest.length ? dest.map((d) => `<div class="batch-destination"><label class="check"><input type="checkbox" data-batch-select="${escape(d.id)}" ${batchSelected.includes(d.id) ? "checked" : ""}><span class="dest-icon" aria-hidden="true">${destinationIcon(d.platform || "Custom")}</span><strong>${escape(d.name)}</strong>${badge(d.platform || "Custom")}</label><textarea data-batch-copy="${escape(d.id)}" aria-label="Adapted copy for ${escape(d.name)}" rows="4" maxlength="10000">${escape(batchText[d.id] || "")}</textarea><small>${escape(d.instructions || "Check this destination's current posting rules.")}</small><div class="actions">${button("Copy caption", "batch-copy", `data-id="${escape(d.id)}"`, "subtle")}${copiedDestinations.has(d.id) ? `<span class="copied-mark" data-copied-mark="${escape(d.id)}">✓ Copied</span>` : ""}${button(shareLaunch(d, batchText[d.id] || "").prefilled ? "Open prefilled composer ↗" : "Open posting page ↗", "batch-open", `data-id="${escape(d.id)}"`, "subtle")}${button("Share caption ↗", "batch-share", `data-id="${escape(d.id)}"`, "text-button")}</div></div>`).join("") : `<div class="empty"><h3>No destinations yet</h3><p>Add your Reddit community, personal profile, or custom posting URL in Settings.</p>${button("Add destination", "batch-settings", "", "primary")}</div>`}${blockedDestinations.length ? `<div class="notice" role="alert"><strong>${blockedDestinations.length} tab${blockedDestinations.length === 1 ? "" : "s"} blocked.</strong><p>Allow pop-ups for ghostpost.planet-x.co, or open each destination below.</p><div class="actions">${blockedDestinations.map((b) => link(b.url, escape(b.name))).join("")}</div></div>` : ""}<div class="actions">${button("Open selected pages ↗", "batch-open-all", !dest.length ? "disabled" : "", "subtle")}${button("Copy all captions", "batch-copy-all", !dest.length ? "disabled" : "", "subtle")}${button("Save selected manual tasks", "batch-save", !dest.length || busy ? "disabled" : "", "primary")}</div><p class="hint">Opening a destination copies its caption first — paste it in the composer. Supported compose intents pass text to the platform; other sites need manual paste. System Share can hand content to an installed app when supported. Review before publishing.</p></dialog>`;
}
const guide: Record<
  View,
  { title: string; detail: string; steps: string[]; tip: string }
> = {
    today: {
      title: "Welcome to Mission Control",
      detail:
        "Your private bridge from Buffer to the places you publish by hand.",
      steps: [
        "Connect Buffer and refresh your channels.",
        "Use Next post to prepare manual cross-posts.",
        "Track what you published yourself.",
      ],
      tip: "Start with Next post — it pulls your soonest Buffer post into the prepare flow.",
    },
    queue: {
      title: "On the radar",
      detail:
        "These are real records returned by Buffer, not simulated publishing.",
      steps: [
        "Refresh your scheduled queue.",
        "Filter by date or channel.",
        "Prepare any post for a manual destination.",
      ],
      tip: "Posts sharing a publish minute group into one campaign card — switch versions with the tabs.",
    },
    composer: {
      title: "Create in your own space",
      detail: "GhostPost drafts stay private and separate from Buffer.",
      steps: [
        "Write and save a draft.",
        "Adapt the draft for a destination.",
        "Copy and publish manually.",
      ],
      tip: "Write once, then Cross-post — I'll adapt the caption for each destination.",
    },
    history: {
      title: "Every signal has a story",
      detail:
        "Buffer activity and your manual completion reports are clearly separated.",
      steps: [
        "Refresh published history.",
        "Review manual tasks.",
        "Mark completion only after publishing yourself.",
      ],
      tip: "Only mark a task complete after you've actually published it yourself.",
    },
    settings: {
      title: "Connect your orbit",
      detail: "Configure Buffer and your favorite manual destinations.",
      steps: [
        "Connect your own Buffer account.",
        "Add HTTPS posting URLs for each destination.",
        "Review exports, privacy and connection health.",
      ],
      tip: "Add each destination's posting URL once — I'll open it prefilled next time.",
    },
    workshop: {
      title: "Workshop — think it through first",
      detail:
        "A scratchpad for new posts. Quick ideas below, no Buffer involved.",
      steps: [
        "Pick a quick idea to start from.",
        "Write it in your own words.",
        "Post now, schedule a reminder, or save it to drafts.",
      ],
      tip: "Workshop drafts are yours alone — nothing here touches Buffer.",
    },
    buffer: {
      title: "Everything Buffer holds",
      detail:
        "Every loaded Buffer post as its own card, with its picture and media.",
      steps: [
        "Search or filter by channel.",
        "Open a card to see the full caption and media.",
        "Save it to drafts, schedule a reminder, or prepare it by hand.",
      ],
      tip: "This is the full record — the queue groups campaigns, here each post stands alone.",
    },
    schedule: {
      title: "Everything lined up",
      detail:
        "GhostPost reminders and Buffer's schedule in one place — pick a day on the calendar to filter both lists.",
      steps: [
        "GhostPost reminders are listed first — they publish from you, not the app.",
        "Buffer scheduled posts publish from Buffer itself.",
        "Scheduling posts on Buffer through GhostPost is coming soon.",
      ],
      tip: "The calendar dots are pink for GhostPost reminders and mint for Buffer scheduled posts.",
    },
  };
// Standing rule (Dec 1): the guide NEVER opens on its own. It opens only
// when the user taps Guide — or a Guide tap that was queued behind a task
// dialog. There is one global "seen" key, not one per view: the old per-view
// keys are why dismissing on one page let the guide pop up again on the next.
function guideSeenKey() {
  return "ghostpost-guide-v2:" + (user?.userId || "guest");
}
function guideHintKey() {
  return "ghostpost-guide-hint-v2:" + (user?.userId || "guest");
}
const guidePageForView = (v: View) =>
  ({
    today: 1,
    queue: 2,
    composer: 3,
    settings: 4,
    history: 5,
    workshop: 3,
    buffer: 2,
    schedule: 5,
  })[v];
const guidePages: {
  title: string;
  detail: string;
  steps: string[];
  tip: string;
}[] = [
  {
    title: "Welcome to GhostPost",
    detail: "Buffer in, you publish by hand.",
    steps: [
      "Connect Buffer and refresh your channels.",
      "Prepare a post for your manual destinations.",
      "Mark it done once you've published it yourself.",
    ],
    tip: "Nothing here publishes for you — that's the point.",
  },
  guide.today,
  {
    ...guide.queue,
    detail:
      guide.queue.detail + " The timeline sidebar shows the latest 12 posts.",
  },
  guide.composer,
  { ...guide.settings, title: "Destinations & cross-posting" },
  guide.history,
  {
    title: "Shortcuts & power moves",
    detail: "Small moves that save the most clicks.",
    steps: [
      "Ctrl/⌘+S saves a draft from the composer.",
      "Copy-all grabs every selected caption at once.",
      "Open selected pages opens one tab per destination — allow pop-ups for this site to open them all.",
    ],
    tip: "One click opens one tab — allow pop-ups for this site to open them all.",
  },
];
// Opens only on an explicit user tap (force). A plain call does nothing:
// no auto-open on load, on view change, or after scrolling through pages.
export function showCoach(force = false) {
  if (!force) return;
  guidePage = guidePageForView(view);
  coachVisible = true;
  guideHintVisible = false;
  try {
    localStorage.setItem(guideHintKey(), "seen");
  } catch {
    /* Optional guide preference. */
  }
}
function dismissCoach() {
  try {
    localStorage.setItem(guideSeenKey(), "seen");
    localStorage.setItem(guideHintKey(), "seen");
  } catch {
    /* Optional guide preference. */
  }
  coachVisible = false;
  guideHintVisible = false;
}
// Initial load only: show the one-time hint bubble, unless it was already
// dismissed (or the guide was already opened). Never called on navigation,
// so it cannot reappear when the user changes pages.
export function maybeShowGuideHint() {
  try {
    guideHintVisible =
      localStorage.getItem(guideHintKey()) !== "seen" &&
      localStorage.getItem(guideSeenKey()) !== "seen";
  } catch {
    guideHintVisible = true;
  }
}
function dismissGuideHint() {
  try {
    localStorage.setItem(guideHintKey(), "seen");
  } catch {
    /* Optional guide preference. */
  }
  guideHintVisible = false;
}
function guideHintPanel() {
  if (!guideHintVisible || coachVisible || prepare || batchPost) return "";
  return `<div class="guide-bubble"><button type="button" class="guide-bubble-open" data-action="coach-open" aria-label="Open the guide"><span class="guide-bubble-ghost" aria-hidden="true">${ghost}</span><span>Tap me for hints</span></button><button type="button" class="guide-bubble-dismiss" data-action="guide-hint-dismiss" aria-label="Dismiss the guide hint">✕</button></div>`;
}
function maybeOpenPendingGuide() {
  if (!coachPending) return;
  coachPending = false;
  showCoach(true);
}
function coachPanel() {
  if (!coachVisible || prepare || batchPost) return "";
  const page = guidePages[guidePage] ?? guidePages[0];
  const total = guidePages.length;
  const pageNum = guidePage + 1;
  const last = guidePage === total - 1;
  return `<section class="coach-card" role="dialog" aria-modal="false" aria-label="Page guide, page ${pageNum} of ${total}" tabindex="0"><span class="coach-ghost" aria-hidden="true">${ghost}</span><div class="coach-top"><span class="section-label">✦ FIRST LOOK · GHOSTPOST GUIDE</span>${button(closeIcon, "coach-dismiss", 'aria-label="Dismiss guide"', "text-button")}</div><div aria-live="polite"><h2>${escape(page.title)}</h2><p>${escape(page.detail)}</p><ol>${page.steps.map((x) => `<li>${escape(x)}</li>`).join("")}</ol><p class="coach-tip"><strong>Ghost tip:</strong> ${escape(page.tip)}</p></div><div class="coach-footer">${button("← Back", "coach-back", guidePage === 0 ? "disabled" : "", "subtle")}<span class="coach-dots" role="group" aria-label="Guide pages">${guidePages.map((_, i) => `<button type="button" data-action="coach-page" data-id="${i}" aria-label="Go to guide page ${i + 1} of ${total}"${i === guidePage ? ' aria-current="true"' : ""} class="coach-dot${i === guidePage ? " active" : ""}"></button>`).join("")}</span><span class="coach-count">${pageNum} / ${total}</span>${button(last ? "Got it ✓" : "Next →", last ? "coach-dismiss" : "coach-next", "", "primary")}</div></section>`;
}
const escape = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
const active = (items: Item[]) => items.filter((item) => !item.archived);
const dateKey = (value: string | number) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
const today = () => dateKey(Date.now());
const date = (value?: string | number | null) => {
  if (!value) return "Not scheduled";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? "Not scheduled"
    : parsed.toLocaleString([], {
        dateStyle: "medium",
        timeStyle: "short",
      });
};
const localInput = (value?: string) => {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return `${dateKey(value)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const url = (value?: string) => {
  try {
    const parsed = new URL(value || "");
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
      ? parsed.href
      : "";
  } catch {
    return "";
  }
};
const link = (href: string | undefined, label: string) =>
  url(href)
    ? `<a class="button subtle" href="${escape(url(href))}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`
    : `<button type="button" class="button subtle" disabled title="No link was returned for this item">${escape(label)} (no link)</button>`;
const button = (label: string, action: string, extra = "", style = "") =>
  `<button type="button" class="${style}" data-action="${action}" ${extra}>${label}</button>`;
const badge = (label: string, style = "") =>
  `<span class="badge ${style}">${escape(label)}</span>`;
const ghost = `<svg viewBox="0 0 64 72" aria-hidden="true"><path d="M9 59V29C9 0 55 0 55 29v35l-12-6-11 7-11-7-12 6Z" fill="var(--ghost-fill)" stroke="var(--ghost-stroke)" stroke-width="3"/><ellipse cx="24" cy="32" rx="6.5" ry="9" fill="var(--ghost-eye)"/><ellipse cx="40" cy="32" rx="6.5" ry="9" fill="var(--ghost-eye)"/><path d="M21.5 29.5l5 5M26.5 29.5l-5 5" stroke="var(--ghost-x)" stroke-width="4.5" stroke-linecap="round" opacity="0.35"/><path d="M21.5 29.5l5 5M26.5 29.5l-5 5" stroke="var(--ghost-x)" stroke-width="2" stroke-linecap="round"/><path d="M37.5 29.5l5 5M42.5 29.5l-5 5" stroke="var(--ghost-x)" stroke-width="4.5" stroke-linecap="round" opacity="0.35"/><path d="M37.5 29.5l5 5M42.5 29.5l-5 5" stroke="var(--ghost-x)" stroke-width="2" stroke-linecap="round"/><path d="M27 46q5 4 10 0" fill="none" stroke="var(--ghost-stroke)" stroke-width="2.5" stroke-linecap="round"/></svg>`;
// Planet X mark, traced from the supplied logo file (white planet disc, hot
// pink ring). Measured from the file: ring centre (418, 671), major axis
// 262px at -25 degrees, minor axis 72px, ring colour #fc1692, disc radius
// ~150px — scaled into a 64x38 viewBox. The ring is drawn over the disc
// (the full lockup's behind/in-front split is not reproduced at this size).
// The source file is a white-background JPEG, not a transparent PNG, so the
// mark ships as this traced SVG instead of the raster file — and the
// snapshot push route accepts UTF-8 files only, so no binary asset can ride
// along. The "PLANET.X" lettering is HTML text, not part of the image.
const planetXMark = `<svg viewBox="0 0 64 38" aria-hidden="true"><circle cx="33.7" cy="19" r="18.5" fill="var(--mark-disc)"/><ellipse cx="33.7" cy="19" rx="32.3" ry="8.9" fill="none" stroke="var(--mark-ring)" stroke-width="2.6" transform="rotate(-25 33.7 19)"/></svg>`;
const themeIcons = {
  // Filled shapes, not stroked outlines: the old sun was a thin ring and
  // read as a circle, not a theme switcher. The icon shows the selected
  // theme — sun for light, moon for dark.
  light: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="currentColor"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  dark: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" fill="currentColor"/></svg>`,
};
// Theme state — dark default, persisted per browser. Applied to
// documentElement so the CSS [data-theme="light"] block takes over.
// The key is v2 on purpose: a "light" saved under the v1 key (by trying the
// toggle once, or by an automated session driving the same browser) kept
// restoring light on every load even though the code default is dark, and
// that is what the owner saw. The v2 key ignores that stale value once;
// the toggle still persists the choice going forward.
const THEME_KEY = "ghostpost-theme-v2";
let theme: "dark" | "light" = "dark";
// theme-color follows the app theme (dark #100b18, light #f7f1f9) so the
// installed app and the browser chrome match the page. The static value
// in the layout is the dark default; this keeps it live after a toggle.
const THEME_COLORS = { dark: "#100b18", light: "#f7f1f9" } as const;
function syncThemeColor() {
  try {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      // The layout normally ships this; create it if it is ever missing
      // so the installed app and browser chrome still match the theme.
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", THEME_COLORS[theme]);
  } catch {
    /* Optional meta. */
  }
}
export function applyTheme() {
  try {
    localStorage.removeItem("ghostpost-theme");
    const saved = localStorage.getItem(THEME_KEY);
    theme = saved === "light" ? "light" : "dark";
  } catch {
    theme = "dark";
  }
  document.documentElement.dataset.theme = theme;
  syncThemeColor();
}
function themeToggle() {
  const next = theme === "dark" ? "light" : "dark";
  return `<button type="button" class="theme-toggle" data-action="theme-toggle" aria-label="Switch to ${next} theme" title="Switch to ${next} theme">${themeIcons[theme]}</button>`;
}
function profileMenu() {
  return `<div class="profile-menu" role="menu" aria-label="Account options"><div class="profile-menu-head"><strong>${escape(user?.name || "Account")}</strong><small>${escape(user?.email || "")}</small></div><button type="button" data-action="profile-settings" role="menuitem">Profile &amp; settings</button><button type="button" data-action="update-info" role="menuitem">Update info</button><button type="button" data-action="signout" role="menuitem">Sign out</button></div>`;
}
const dockIcons = {
  home: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.5 12 4l8 7.5M6 10.5V20h12v-9.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  next: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  draft: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  sync: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  guide: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><text x="12" y="16.5" text-anchor="middle" font-size="12" font-weight="700" fill="currentColor">?</text></svg>`,
};
const closeIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const backIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const dockButton = (
  icon: string,
  label: string,
  action: string,
  extra = "",
  style = "",
) =>
  button(
    `<span class="dock-ico" aria-hidden="true">${icon}</span><span class="dock-label">${label}</span>`,
    action,
    extra,
    style,
  );
function toast(text: string) {
  toastEl.textContent = text;
  toastEl.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 5500);
}
function errorMessage(error: unknown) {
  const data = (
    error as {
      response?: {
        data?: { error?: string; message?: string; requestId?: string };
      };
      data?: { error?: string };
    }
  )?.response?.data;
  const rawMessage = error instanceof Error ? error.message : "";
  if (
    /failed to fetch|load failed|networkerror|network request failed/i.test(
      rawMessage,
    )
  )
    return "GhostPost couldn't be reached. Check your connection and retry.";
  return (
    (data?.error
      ? data.error + (data.requestId ? " Reference: " + data.requestId : "")
      : undefined) ||
    data?.message ||
    (error as { data?: { error?: string } })?.data?.error ||
    (error instanceof Error
      ? error.message
      : "Could not complete this action. Retry.")
  );
}
// The server's error code is the classification — never the message text.
// Round 8 matched /rate limit/i on the message, so any failure whose
// wording mentioned a limit (including a future one) was treated as a
// rate limit, and a real 429 that arrived with different wording would
// have been missed. The api client attaches the server's JSON body at
// error.response.data, so the code rides along with every failure.
function errorCode(error: unknown): string {
  const code = (error as { response?: { data?: { code?: unknown } } })
    ?.response?.data?.code;
  return typeof code === "string" ? code : "";
}
// Buffer's reset delay in seconds, when the server knew it (from Buffer's
// own RateLimit / Retry-After headers on a 429). 0 means unknown.
function errorRetryAfterSeconds(error: unknown): number {
  const value = (
    error as { response?: { data?: { retryAfterSeconds?: unknown } } }
  )?.response?.data?.retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}
function formatResetTime(seconds: number): string {
  if (seconds < 90) return "about a minute";
  if (seconds < 3600) return `about ${Math.round(seconds / 60)} minutes`;
  if (seconds < 86400) {
    const hours = Math.round(seconds / 3600);
    return `about ${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return "about a day";
}
async function run(action: () => Promise<void>) {
  if (busy) {
    toast("Working… please wait.");
    return;
  }
  busy = true;
  message = "";
  render();
  try {
    await action();
  } catch (error) {
    message = errorMessage(error);
    toast(message);
  } finally {
    busy = false;
    render();
  }
}
const noData = (title: string, detail: string, action = "") =>
  `<div class="empty"><span class="empty-ghost" aria-hidden="true">${ghost}</span><h3>${title}</h3><p>${detail}</p>${action}</div>`;
const readonlyNote = `<p class="hint">GhostPost reads your Buffer activity. Drafts and manual tasks are saved here. Publishing happens in Buffer or at your destination.</p>`;
function navigation() {
  const items: {
    label: string;
    href: string;
    activeView: View;
    action?: string;
    navClass?: string;
  }[] = [
    { label: "Workshop", href: "#workshop", activeView: "workshop" },
    { label: "Schedule", href: "#schedule", activeView: "schedule" },
    {
      label: "BUFFER",
      href: "#buffer",
      activeView: "buffer",
      navClass: "buffer-nav",
    },
    { label: "History", href: "#history", activeView: "history" },
    { label: "Settings", href: "#settings", activeView: "settings" },
  ];
  return items
    .map(
      (item) =>
        `<a href="${item.href}"${item.action ? ` data-action="${item.action}"` : ""}${item.navClass ? ` class="${item.navClass}"` : ""} ${view === item.activeView ? 'aria-current="page"' : ""}>${item.label}</a>`,
    )
    .join("");
}
function timeline() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3);
  const days = Array.from({ length: 10 }, (_, index) => {
    const d = new Date(start);
    d.setDate(d.getDate() + index);
    const key = dateKey(d.toISOString());
    const count = [...queue, ...history].filter(
      (post) => dateKey(post.sentAt || post.dueAt || post.createdAt) === key,
    ).length +
      active(ws.drafts).filter(
        (d) => d.plannedAt && dateKey(d.plannedAt) === key,
      ).length +
      active(ws.tasks).filter(
        (t) =>
          t.plannedAt && t.state === "scheduled" && dateKey(t.plannedAt) === key,
      ).length;
    return `<button data-action="day" data-id="${key}" class="day ${selectedDay === key ? "selected" : ""}" aria-pressed="${selectedDay === key}"><span>${d.toLocaleDateString([], { weekday: "short" })}</span><strong>${d.getDate()}</strong><i class="${count ? "has-post" : ""}"></i></button>`;
  }).join("");
  const posts = [...queue, ...history]
    .filter(
      (post) =>
        (!selectedDay ||
          dateKey(post.sentAt || post.dueAt || post.createdAt) ===
            selectedDay) &&
        (!channelFilter || post.channelId === channelFilter),
    )
    .sort(
      (a, b) =>
        new Date(a.sentAt || a.dueAt || a.createdAt).getTime() -
        new Date(b.sentAt || b.dueAt || b.createdAt).getTime(),
    )
    .slice(0, 12);
  return `<aside class="timeline" aria-label="Publishing timeline"><div class="section-label">YOUR PUBLISHING RHYTHM</div><h2>On the radar<span class="cyan">.</span></h2><p class="muted">${now.toLocaleDateString([], { month: "long", year: "numeric" })}</p><div class="days">${days}</div><label class="compact">Jump to date<input type="date" id="day-picker" value="${selectedDay}"></label>${selectedDay ? button("Clear date", "clear-day", "", "text-button") : ""}<div class="section-row"><h3>Activity</h3><small>${selectedDay ? escape(selectedDay) : "Loaded records"}</small></div><div class="timeline-items">${posts.length ? posts.map((post) => `<button class="timeline-item" data-action="prepare-post" data-id="${escape(post.id)}"><span class="dot ${post.status === "error" ? "danger" : ""}"></span><span><small>${escape(date(post.sentAt || post.dueAt))}</small><strong>${escape((post.text || "").slice(0, 65) || "Media post")}</strong><small>${escape(channels.find((ch) => ch.id === post.channelId)?.name || post.channelId)} · ${escape(post.status)}</small></span></button>`).join("") : `<div class="quiet">No activity loaded for this date. Refresh Buffer to see available records.</div>`}</div>${button("Full schedule →", "schedule", "", "text-button")}</aside>`;
}
function filters(includeStatus = true) {
  return `<div class="filters"><label><span class="sr-only">Search content</span><input id="search" type="search" placeholder="Search loaded content…" value="${escape(search)}"></label><label><span class="sr-only">Filter channel</span><select id="channel-filter"><option value="">All channels</option>${channels.map((ch) => `<option value="${escape(ch.id)}" ${ch.id === channelFilter ? "selected" : ""}>${escape(ch.name)}</option>`).join("")}</select></label>${includeStatus ? `<label><span class="sr-only">Filter status</span><select id="status-filter"><option value="">All statuses</option>${["scheduled", "sending", "needs_approval", "draft", "sent", "error"].map((status) => `<option ${statusFilter === status ? "selected" : ""}>${status}</option>`).join("")}</select></label>` : ""}${selectedDay ? badge(selectedDay) : ""}</div>`;
}
function filtered(posts: Post[]) {
  return posts.filter(
    (post) =>
      (!search ||
        (post.text || "").toLowerCase().includes(search.toLowerCase())) &&
      (!channelFilter || post.channelId === channelFilter) &&
      (!statusFilter || post.status === statusFilter) &&
      (!selectedDay ||
        dateKey(post.sentAt || post.dueAt || post.createdAt) === selectedDay),
  );
}
function postCard(post: Post, selectable = false) {
  const channel = channels.find((item) => item.id === post.channelId);
  return `<article class="post-card"><div class="post-top"><div class="avatar">${escape(channel?.service?.slice(0, 2).toUpperCase() || "B")}</div><div><strong>${escape(channel?.name || post.channelId)}</strong><small>${escape(channel?.service || "Buffer")} · ${escape(date(post.sentAt || post.dueAt || post.createdAt))}</small></div>${badge(post.status, post.status === "error" ? "bad" : post.status === "sent" ? "good" : "")}</div><p class="post-text">${escape(post.text || "Media-only post")}</p>${mediaPreview(post)}<div class="actions">${selectable ? `<label class="check queue-select"><input type="checkbox" data-queue-select="${escape(post.id)}" ${queueSelected.has(post.id) ? "checked" : ""} aria-label="Select this post for bulk actions">Select</label>` : ""}${button("Adapt for destinations", "batch-post", `data-id="${escape(post.id)}"`, "primary")}${button("Prepare", "prepare-post", `data-id="${escape(post.id)}"`, "subtle")}${button("Copy text", "copy-post", `data-id="${escape(post.id)}"`, "text-button")}${link(post.externalLink, "View post")}</div></article>`;
}
function taskCard(task: Item) {
  return `<article class="task-card"><div class="section-row"><strong>${escape(task.destinationName)}</strong>${badge(task.state === "complete" ? "User-reported complete" : task.state === "scheduled" ? "Scheduled · " + date(task.plannedAt) : "Manual · pending", task.state === "complete" || task.state === "scheduled" ? "good" : "")}</div><p>${escape(task.text?.slice(0, 180))}</p><small>${task.completedAt ? escape(date(task.completedAt)) : task.state === "scheduled" ? "Reminder only — open the destination at the planned time and publish manually." : "Open the destination, publish manually, then confirm completion."}</small><div class="actions">${button("Open task", "open-task", `data-id="${escape(task.id)}"`, "subtle")}${button("Archive", "archive", `data-kind="tasks" data-id="${escape(task.id)}"`, "text-button")}</div></article>`;
}
// Hero ghost wander: the ghost is meant to read as conscious, not as a
// fixed drift loop. On wide screens he glides to a new spot every few
// seconds and stops there; the tip sign fades out with the old message and
// fades back in at the new spot with the next tip. Keywords in each tip are
// highlighted. The loop only runs on desktop widths with motion allowed;
// everywhere else the ghost keeps its existing bob/static behaviour.
const heroTips = [
  `Next post's already in <strong>Buffer</strong> — I'll lay out the <strong>manual versions</strong>.`,
  `One post, <strong>every destination</strong> — adapt the caption for each room.`,
  `<strong>You publish</strong>, I prepare. Mark it done when it's live.`,
  `More from <strong>planet X</strong> — apps, music, experiments. <a href="https://planet-x.co" target="_blank" rel="noopener noreferrer">planet-x.co ↗</a>`,
];
const heroSpots = [
  { x: -72, y: -16, r: -10 },
  { x: 28, y: -20, r: 8 },
  { x: -40, y: 14, r: -5 },
  { x: -78, y: 6, r: 11 },
  { x: 12, y: -24, r: -3 },
  { x: -58, y: -8, r: 7 },
];
let heroSpotIndex = 0;
let heroTipIndex = 0;
let heroWanderStarted = false;
let heroWanderTimer: ReturnType<typeof setTimeout> | undefined;
function heroWanderEnabled() {
  try {
    return (
      typeof matchMedia === "function" &&
      matchMedia("(min-width: 1181px)").matches &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}
function heroSpotStyle() {
  const spot = heroSpots[heroSpotIndex];
  return `transform: translate(${spot.x}px, ${spot.y}px) rotate(${spot.r}deg)`;
}
function applyHeroSpot() {
  // The wander transform goes on the ghost BODY only — the tip sign stays
  // in the stable .hero-ghost wrapper. (Round 7: the sign used to ride the
  // transform, so the text slid and tilted with the ghost instead of
  // staying put in one readable place.)
  const ghostEl = document.querySelector<HTMLElement>(".hero-ghost-body");
  if (!ghostEl) return;
  const spot = heroSpots[heroSpotIndex];
  ghostEl.style.transform = `translate(${spot.x}px, ${spot.y}px) rotate(${spot.r}deg)`;
  document.querySelectorAll(".hero-tip").forEach((tip, i) => {
    tip.classList.toggle("hero-tip-active", i === heroTipIndex);
  });
}
function heroWanderTick() {
  heroWanderTimer = setTimeout(heroWanderTick, 5200);
  if (!heroWanderEnabled() || !document.querySelector(".hero-ghost-body")) return;
  const sign = document.querySelector(".hero-sign");
  sign?.classList.add("hero-sign-faded");
  setTimeout(() => {
    if (!heroWanderEnabled() || !document.querySelector(".hero-ghost-body")) return;
    let next = heroSpotIndex;
    while (next === heroSpotIndex)
      next = Math.floor(Math.random() * heroSpots.length);
    heroSpotIndex = next;
    heroTipIndex = (heroTipIndex + 1) % heroTips.length;
    applyHeroSpot();
    document
      .querySelector(".hero-sign")
      ?.classList.remove("hero-sign-faded");
    // The fade is 0.45s; wait a beat past it so the tip swap happens
    // while the sign is fully hidden — never two tips visible at once.
  }, 500);
}
function startHeroWander() {
  if (heroWanderStarted || !heroWanderEnabled()) return;
  heroWanderStarted = true;
  applyHeroSpot();
  heroWanderTimer = setTimeout(heroWanderTick, 5200);
}
function todayView() {
  const posts = [...queue, ...history].filter(
    (post) => dateKey(post.sentAt || post.dueAt || post.createdAt) === today(),
  );
  const pending = active(ws.tasks).filter((task) => task.state !== "complete");
  const drafts = active(ws.drafts).sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
  );
  return `<section class="hero panel"><div><span class="section-label">MISSION CONTROL · PLANET.X</span><h1>Your next post,<br><em>without the clutter.</em></h1><p>Connect Buffer, adapt your next post for manual destinations, and track the human last mile.</p><div class="actions">${button("Next Buffer post", "next-buffer", !linked || !queue.length ? "disabled" : "", "primary")}${button("Write a draft", "new", "", "subtle")}${linked ? button("View scheduled posts", "schedule", "", "subtle") : button(configured ? "Connect Buffer" : "Set up Buffer", configured ? "connect" : "settings", "", "subtle")}</div></div><div class="hero-ghost"><div class="hero-sign">${heroTips.map((tip, i) => `<span class="hero-tip${i === heroTipIndex ? " hero-tip-active" : ""}">${tip}</span>`).join("")}</div><div class="hero-ghost-body"${heroWanderEnabled() ? ` style="${heroSpotStyle()}"` : ""}>${ghost}</div></div></section>
  <section class="connection-strip panel" aria-label="Buffer connection"><div><strong>${linked ? (reconnect ? "Buffer needs reconnecting" : "Buffer connected") : configured ? "Connect your Buffer account" : "Buffer setup needs finishing"}</strong><p>${linked ? (syncStaleNotice() ? escape(syncStaleNotice()) : lastSync ? "Updated " + escape(date(lastSync)) : "Refresh to load your channels and posts.") : configured ? "Bring your channels, scheduled posts, and history into GhostPost." : "The new deployment needs its Buffer app credentials. You can still work on your drafts."}</p></div>${button(linked ? (reconnect ? "Reconnect" : refreshLabel("Refresh")) : configured ? "Connect Buffer" : "View setup", linked ? (reconnect ? "connect" : "sync") : configured ? "connect" : "settings", busy || (linked && !reconnect && syncBackedOff()) ? "disabled" : "", "subtle")}</section>
  <div class="home-grid"><section><div class="section-row"><h2>Recent drafts</h2>${button("All drafts", "drafts", "", "text-button")}</div>${
    drafts
      .slice(0, 3)
      .map(
        (d) =>
          `<article class="post-card"><h3>${escape(d.title)}</h3><p>${escape(d.text?.slice(0, 160))}</p>${button("Continue writing", "edit-draft", `data-id="${escape(d.id)}"`, "subtle")}</article>`,
      )
      .join("") ||
    noData(
      "Start with an idea",
      "Your saved drafts will be right here.",
      button("Write your first draft", "new", "", "subtle"),
    )
  }</section><section><div class="section-row"><h2>Today’s posts</h2><small>${escape(new Date().toLocaleDateString())}</small></div>${
    posts.length
      ? posts
          .sort((a, b) => (a.dueAt || "").localeCompare(b.dueAt || ""))
          .map((p) => postCard(p))
          .join("")
      : `<div class="panel quiet">${linked ? "No posts loaded for today. Refresh Buffer to check for updates." : "Your Buffer posts will appear here after you connect."}</div>`
  }${pending.length ? `<div class="section-row"><h2>Post by hand</h2>${badge(pending.length + " pending")}</div>${pending.map(taskCard).join("")}` : ""}</section></div>
  <details class="help-panel panel"><summary>How GhostPost works</summary><p>Save a draft here, check your publishing activity in Buffer, or prepare a copy for another destination. Open that destination to publish, then return to record completion. Planning dates are reminders; they do not schedule a post.</p></details>`;
}
function selectionBar(selected: Post[]) {
  return `<div class="selection-bar" role="status" aria-label="Bulk actions for selected posts"><strong>${selected.length} selected</strong><div class="actions">${button("Add to drafts", "bulk-drafts", "", "subtle")}${button("Prepare selected", "bulk-prepare", "", "subtle")}${button("Copy all captions", "bulk-copy", "", "subtle")}${button("Download media", "bulk-download", "", "subtle")}${button("Add manual tasks", "bulk-tasks", "", "primary")}${button("Clear selection", "bulk-clear", "", "text-button")}</div></div>`;
}
function queueView() {
  const posts = filtered(queue);
  const groups = campaignGroups(posts);
  const selected = posts.filter((p) => queueSelected.has(p.id));
  return `<div class="view-title"><div class="section-label">KNOW WHAT’S COMING</div><h1>Your queue<span class="pink">.</span></h1><p>Scheduled, in-flight, approval and draft records from Buffer. Posts sharing the exact publish minute across different channels appear together. Select a channel tab to switch versions.</p></div>${filters()}<div class="actions">${button(refreshLabel("Refresh queue"), "sync-queue", refreshDisabled() ? "disabled" : "", "subtle")}${posts.length ? button("Select all loaded", "bulk-select-all", "", "subtle") : ""}</div>${selected.length ? selectionBar(selected) : ""}${posts.length ? groups.map((g) => campaignCard(g, true)).join("") : noData("No queue records to show", queueLoaded ? "Nothing matches these filters in the loaded pages." : "Connect Buffer and refresh the queue to load available posts.")}${queueCursor ? button("Load more queue records", "more-queue", busy ? "disabled" : "", "subtle wide") : ""}`;
}
function field(
  label: string,
  name: string,
  value: unknown = "",
  extra = "",
  type = "text",
) {
  return `<label>${label}<input type="${type}" name="${name}" value="${escape(value)}" ${extra}></label>`;
}
const destinationPlatforms = DESTINATIONS.map((d) => d.label);
const platformOptions = (current: string) =>
  [
    ...destinationPlatforms,
    ...(destinationPlatforms.includes(current) || !current ? [] : [current]),
  ]
    .map(
      (p) =>
        `<option ${p === current ? "selected" : ""}>${escape(p)}</option>`,
    )
    .join("");
function composerView() {
  return `<div class="view-title"><div class="section-label">THOUGHT → DRAFT → DESTINATION</div><h1>Your drafts<span class="cyan">.</span></h1><p>Save a GhostPost draft, then adapt it for a manual destination.</p></div><form id="composer-form" class="panel"><div class="section-row"><h2>${editor.id ? "Edit draft" : "New draft"}</h2>${badge(dirty ? "Unsaved changes" : editor.id ? "Saved draft" : "Draft-first")}</div>${field("Draft title", "title", editor.title, 'required maxlength="120"')}<label>Content<textarea name="text" rows="8" required maxlength="10000" placeholder="What do you want to put out into the world?">${escape(editor.text)}</textarea></label><div class="section-row"><small id="char-count">${editor.text?.length || 0} / 10,000 characters</small><small>${user ? "Private draft · not published" : "Sign in to save this draft"}</small></div><details class="draft-options"><summary>Platform, campaign & reminder</summary><div class="form-grid"><label>Platform<select name="platform">${["general", "linkedin", "facebook", "reddit", "instagram", "threads", "bluesky", "twitter", "other"].map((p) => `<option ${editor.platform === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>${field("Campaign / tags", "campaign", editor.campaign, 'maxlength="80"')}${field("Planning date (reminder only)", "plannedAt", localInput(editor.plannedAt), "", "datetime-local")}</div><p class="hint">Planning dates do not schedule publishing. Platform limits and media requirements must be checked at the destination.</p></details><div class="actions"><button class="primary" ${!user || busy ? "disabled" : ""}>${busy ? "Saving…" : "Save draft"}</button>${button("Copy text", "copy-editor", "", "subtle")}${button("New draft", "new", "", "text-button")}</div>${!user ? '<p class="hint">Sign in to save account-owned drafts.</p>' : ""}</form><details class="panel preview"><summary>Preview your draft</summary><p id="content-preview" class="post-text">${escape(editor.text || "Your words will appear here.")}</p></details>${(() => {
    const scheduledDrafts = active(ws.drafts)
      .filter((d) => d.plannedAt)
      .sort((a, b) => (a.plannedAt || "").localeCompare(b.plannedAt || ""));
    const scheduledTasks = active(ws.tasks)
      .filter((t) => t.plannedAt && t.state === "scheduled")
      .sort((a, b) => (a.plannedAt || "").localeCompare(b.plannedAt || ""));
    if (!scheduledDrafts.length && !scheduledTasks.length) return "";
    return `<section class="panel scheduled-panel"><div class="section-row"><h2>Scheduled reminders</h2>${badge(scheduledDrafts.length + scheduledTasks.length + " scheduled")}</div><p class="hint">Reminder only — GhostPost does not publish for you. Open the item when the time comes and publish it yourself.</p>${scheduledDrafts.map((d) => `<article class="post-card"><div class="section-row"><h3>${escape(d.title)}</h3>${badge("Scheduled · " + date(d.plannedAt), "good")}</div><p class="post-text">${escape(d.text?.slice(0, 160))}</p><div class="actions">${button("Edit", "edit-draft", `data-id="${escape(d.id)}"`, "subtle")}${button("Post now", "prepare-draft", `data-id="${escape(d.id)}"`, "subtle")}</div></article>`).join("")}${scheduledTasks.map(taskCard).join("")}</section>`;
  })()}<div class="section-row"><h2>Draft library</h2>${badge(active(ws.drafts).length + " drafts")}</div><label><span class="sr-only">Search drafts</span><input id="draft-search" type="search" placeholder="Search drafts by title, text or campaign…" value="${escape(search)}"></label>${
    active(ws.drafts)
      .filter((d) =>
        [d.title, d.text, d.campaign]
          .join(" ")
          .toLowerCase()
          .includes(search.toLowerCase()),
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(
        (d) =>
          `<article class="post-card"><div class="section-row"><h3>${escape(d.title)}</h3>${badge(d.campaign || "GhostPost")}${d.plannedAt ? badge("Scheduled · " + date(d.plannedAt), "good") : ""}${d.sourcePostId ? badge("Buffer source", "good") : ""}</div><p class="post-text">${escape(d.text?.slice(0, 240))}</p><small>${escape(d.platform)} · ${d.plannedAt ? "Planned " + escape(date(d.plannedAt)) : "Unscheduled"}</small><div class="actions">${button("Edit", "edit-draft", `data-id="${escape(d.id)}"`, "subtle")}${button("Cross-post", "prepare-draft", `data-id="${escape(d.id)}"`, "subtle")}${button("Duplicate", "duplicate", `data-id="${escape(d.id)}"`, "text-button")}${button("Archive", "archive", `data-kind="drafts" data-id="${escape(d.id)}"`, "text-button")}</div></article>`,
      )
      .join("") ||
    noData(
      "Room for your next idea",
      "Saved drafts will appear here. They remain separate from Buffer drafts.",
    )
  }`;
}
const workshopIdeas: { label: string; starter: string }[] = [
  { label: "Announcement", starter: "Big news: " },
  { label: "Behind the scenes", starter: "Behind the scenes: " },
  { label: "Question", starter: "Quick question for you: " },
  { label: "Link share", starter: "Worth a read: " },
  { label: "Milestone", starter: "We just hit " },
  { label: "Tip", starter: "Quick tip: " },
];
// Per-card schedule datetime for the BUFFER view (kept in memory so the
// value survives re-renders while the user types elsewhere).
const bufferScheduleAt = new Map<string, string>();
function workshopView() {
  return `<div class="view-title"><div class="section-label">THINK IT THROUGH FIRST</div><h1>Workshop<span class="pink">.</span></h1><p>A scratchpad for new posts. Start from a quick idea, write it in your own words — nothing here touches Buffer.</p></div><section class="panel workshop-panel"><div class="workshop-ghost" aria-hidden="true">${ghost}</div><div class="workshop-ideas"><span class="section-label">QUICK IDEAS</span><div class="actions">${workshopIdeas.map((idea) => button(idea.label, "workshop-idea", `data-id="${escape(idea.label)}"`, "subtle")).join("")}</div></div><form id="workshop-form"><div class="section-row"><h2>${workshopEditor.id ? "Edit workshop draft" : "New post"}</h2>${badge(workshopDirty ? "Unsaved changes" : "Scratchpad")}</div>${field("Title", "title", workshopEditor.title, 'maxlength="120"')}<label>Content<textarea name="text" rows="8" required maxlength="10000" placeholder="What do you want to put out into the world?">${escape(workshopEditor.text)}</textarea></label><div class="section-row"><small id="workshop-char-count">${workshopEditor.text?.length || 0} / 10,000 characters</small><small>Private · not published</small></div><div class="form-grid"><label>Platform<select name="platform">${["general", "linkedin", "facebook", "reddit", "instagram", "threads", "bluesky", "twitter", "other"].map((p) => `<option ${workshopEditor.platform === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>${field("Reminder date (optional)", "plannedAt", localInput(workshopEditor.plannedAt), "", "datetime-local")}</div><p class="hint">Post now opens the manual publish flow. Schedule saves a reminder only — GhostPost does not publish for you. Save to drafts keeps it here for further editing.</p><div class="actions">${button("Post now", "workshop-post-now", !user || busy || !workshopEditor.text?.trim() ? "disabled" : "", "primary")}${button("Schedule", "workshop-schedule", !user || busy || !workshopEditor.text?.trim() ? "disabled" : "", "subtle")}${button("Save to drafts", "workshop-save-draft", !user || busy ? "disabled" : "", "subtle")}${button("Clear", "workshop-clear", "", "text-button")}</div>${!user ? '<p class="hint">Sign in to save workshop drafts to your account.</p>' : ""}</form></section>`;
}
const BUFFER_SERVICE_LABELS: Record<string, string> = {
  linkedin: "LinkedIn",
  facebook: "Facebook",
  threads: "Threads",
  twitter: "X",
  x: "X",
  instagram: "Instagram",
  tiktok: "TikTok",
  pinterest: "Pinterest",
  bluesky: "Bluesky",
  youtube: "YouTube",
  reddit: "Reddit",
  google_business: "Google Business",
};
function serviceLabel(service: string) {
  return (
    BUFFER_SERVICE_LABELS[service.toLowerCase()] ||
    (service ? service.charAt(0).toUpperCase() + service.slice(1) : "Buffer")
  );
}
// One big thumbnail for the browse grid: the first asset only. Video uses
// its poster image; audio or a missing asset gets a plain tile. The full
// media gallery still lives in the queue/history card and the prepare flow.
//
// Thumbnail source: Buffer's own public thumbnail/source URL, loaded
// directly. The grid used to route every thumbnail through the
// authenticated /api/buffer/media proxy, which re-fetches the post from
// Buffer, re-derives the asset key, and re-downloads the file on every
// request — any single failure in that chain (stale key after re-fetch,
// expired or rejected thumbnail URL at download, rate limit) left the
// card with a broken image, and it failed live even signed in. The direct
// URL is the file Buffer generated for display; the proxy stays as the
// onerror fallback (it re-fetches the post, so a fresh thumbnail URL is
// tried) and the tile degrades to an honest empty state if both fail.
function bufferThumb(post: Post) {
  const assets = post.assets || [];
  const asset = assets[0];
  const more =
    assets.length > 1
      ? `<span class="buffer-thumb-more">+${assets.length - 1} more</span>`
      : "";
  if (!asset)
    return `<div class="buffer-thumb buffer-thumb-empty" aria-hidden="true"><span>No media</span></div>`;
  const proxy = (thumbnail: boolean) =>
    mediaPath(post.id, asset.key, thumbnail);
  if (asset.mimeType.startsWith("video/")) {
    if (asset.thumbnail)
      return `<div class="buffer-thumb"><img loading="lazy" referrerpolicy="no-referrer" src="${escape(asset.thumbnail)}" data-buffer-thumb data-proxy-src="${escape(proxy(true))}" alt="Video thumbnail"><span class="buffer-thumb-play">▶ Video</span>${more}</div>`;
    // Buffer returned no poster for this video — the card used to show an
    // empty "▶ Video" tile and never even tried to load anything. Let the
    // browser show the video's own first frame instead: a <video> with
    // preload="metadata" and no poster displays frame 0 once metadata loads.
    // That is a real thumbnail from the post itself, never placeholder art.
    // If the direct file fails, the shared onerror handler retries once
    // through the media proxy, then degrades to the honest empty state.
    const direct = asset.source ? escape(asset.source) : "";
    if (!direct)
      return `<div class="buffer-thumb buffer-thumb-empty" aria-hidden="true"><span>▶ Video</span>${more}</div>`;
    return `<div class="buffer-thumb"><video preload="metadata" muted playsinline disablepictureinpicture referrerpolicy="no-referrer" src="${direct}" data-buffer-thumb data-proxy-src="${escape(proxy(false))}" aria-label="Video thumbnail"></video><span class="buffer-thumb-play">▶ Video</span>${more}</div>`;
  }
  if (asset.mimeType.startsWith("audio/"))
    return `<div class="buffer-thumb buffer-thumb-empty" aria-hidden="true"><span>♪ Audio</span>${more}</div>`;
  // Images: prefer the smaller thumbnail file Buffer generated; fall back
  // to the full source image when Buffer returned no thumbnail.
  const direct = asset.thumbnail || asset.source;
  if (!direct)
    return `<div class="buffer-thumb"><img loading="lazy" referrerpolicy="no-referrer" src="${escape(proxy(false))}" data-buffer-thumb alt="Post image">${more}</div>`;
  return `<div class="buffer-thumb"><img loading="lazy" referrerpolicy="no-referrer" src="${escape(direct)}" data-buffer-thumb data-proxy-src="${escape(proxy(Boolean(asset.thumbnail)))}" alt="Post image">${more}</div>`;
}
// The card title is the post's first line, bold — Buffer posts have no
// title field. Media-only posts get no title row.
function bufferTitle(post: Post) {
  const first =
    (post.text || "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) || "";
  return first.slice(0, 80);
}
// Hours since a sent post went live. Buffer's read API does expose post
// metrics (including views) in principle — but only to a personal API key;
// an OAuth App Client like GhostPost's cannot read them (the insightsRead
// scope is unavailable to App Clients). So views are never shown and never
// faked: the analytics side is hours-live for sent posts, the due date for
// posts still to come.
function hoursLive(post: Post) {
  const sent = post.sentAt ? Date.parse(post.sentAt) : NaN;
  if (!Number.isFinite(sent)) return "";
  const hours = Math.max(0, Math.floor((Date.now() - sent) / 3600000));
  if (hours < 1) {
    const minutes = Math.max(0, Math.floor((Date.now() - sent) / 60000));
    return `${minutes}m live`;
  }
  if (hours < 48) return `${hours}h live`;
  return `${Math.floor(hours / 24)}d live`;
}
function bufferCard(post: Post, platforms: string[]) {
  const scheduleValue =
    bufferScheduleAt.get(post.id) || localInput(post.dueAt || "");
  const title = bufferTitle(post);
  const analytics =
    post.status === "sent"
      ? hoursLive(post) || post.status
      : post.dueAt
        ? `Due ${date(post.dueAt)}`
        : post.status;
  return `<article class="buffer-card"><div class="buffer-thumb-wrap">${bufferThumb(post)}${badge(post.status, post.status === "error" ? "bad" : post.status === "sent" ? "good" : "")}</div><div class="buffer-card-body">${title ? `<h3 class="buffer-card-title">${escape(title)}</h3>` : ""}<div class="buffer-card-foot"><div class="buffer-platforms" aria-label="Posted to">${platforms.map((service) => `<span class="platform-chip">${escape(serviceLabel(service))}</span>`).join("")}</div><span class="buffer-analytics">${escape(analytics)}</span></div><div class="buffer-card-actions"><label>Reminder date<input type="datetime-local" data-schedule-at="${escape(post.id)}" value="${escape(scheduleValue)}"></label><div class="actions">${button("Save to drafts", "buffer-draft", `data-id="${escape(post.id)}"`, "subtle")}${button("Schedule", "buffer-schedule", `data-id="${escape(post.id)}"`, "subtle")}${button("Post now", "buffer-post-now", `data-id="${escape(post.id)}"`, "primary")}</div><p class="hint">Schedule saves a reminder only — GhostPost does not publish for you.</p></div></div></article>`;
}
function bufferView() {
  const posts = [...filtered(queue), ...filtered(history)].sort(
    (a, b) =>
      new Date(b.sentAt || b.dueAt || b.createdAt).getTime() -
      new Date(a.sentAt || a.dueAt || a.createdAt).getTime(),
  );
  // Platforms per post: its own channel plus the sibling channels of the
  // same campaign (same content posted to several platforms). Real loaded
  // records only — never guessed.
  const platformServices = new Map<string, string[]>();
  for (const group of campaignGroups(posts)) {
    const services = [
      ...new Set(
        group.map(
          (p) =>
            channels.find((ch) => ch.id === p.channelId)?.service || "Buffer",
        ),
      ),
    ];
    for (const p of group) platformServices.set(p.id, services);
  }
  return `<div class="view-title"><div class="section-label">EVERYTHING BUFFER HOLDS</div><h1>Buffer<span class="pink">.</span></h1><p>Browse by picture — every loaded Buffer post as its own card, showing where it was posted. Search or filter, then save it, schedule a reminder, or prepare it by hand.</p></div>${filters()}<div class="actions">${button(refreshLabel("Refresh Buffer"), "sync", refreshDisabled() ? "disabled" : "", "subtle")}${button("View grouped campaigns", "queue", "", "subtle")}${button("View schedule", "schedule", "", "subtle")}</div>${posts.length ? `<div class="buffer-grid">${posts.map((post) => bufferCard(post, platformServices.get(post.id) || [])).join("")}</div>` : noData("No Buffer posts loaded", syncError ? "The Buffer sync failed, so nothing is loaded yet — retrying automatically. Your posts will appear once the sync succeeds." : linked ? "Nothing matches these filters in the loaded pages." : "Connect Buffer and refresh to load your posts.")}${queueCursor ? button("Load more queue records", "more-queue", busy ? "disabled" : "", "subtle wide") : ""}${historyCursor ? button("Load more history", "more-history", busy ? "disabled" : "", "subtle wide") : ""}`;
}
// Schedule page: GhostPost reminders + Buffer's scheduled posts in one
// place, over a month calendar, plus the coming-soon section for scheduling
// posts on Buffer through GhostPost (needs the write path — designed and
// laid out here, not built).
const SCHEDULE_BUFFER_STATUSES = ["scheduled", "sending", "needs_approval"];
function scheduleMonthParts() {
  const now = new Date();
  if (/^\d{4}-\d{2}$/.test(scheduleMonth)) {
    const [y, m] = scheduleMonth.split("-").map(Number);
    return { year: y, month: m };
  }
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}
function shiftScheduleMonth(delta: number) {
  const { year, month } = scheduleMonthParts();
  const d = new Date(year, month - 1 + delta, 1);
  scheduleMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function scheduleCalendar(
  ghostByDay: Map<string, number>,
  bufferByDay: Map<string, number>,
) {
  const { year, month } = scheduleMonthParts();
  const first = new Date(year, month - 1, 1);
  const lead = first.getDay();
  const daysInMonth = new Date(year, month, 0).getDate();
  const prevDays = new Date(year, month - 1, 0).getDate();
  const label = first.toLocaleDateString([], { month: "long", year: "numeric" });
  const cells: string[] = [];
  for (let i = 0; i < 42; i++) {
    const dayNum = i - lead + 1;
    let key = "";
    let num = 0;
    let other = false;
    if (dayNum < 1) {
      num = prevDays + dayNum;
      other = true;
      key = dateKey(new Date(year, month - 2, num).getTime());
    } else if (dayNum > daysInMonth) {
      num = dayNum - daysInMonth;
      other = true;
      key = dateKey(new Date(year, month, num).getTime());
    } else {
      num = dayNum;
      key = dateKey(new Date(year, month - 1, num).getTime());
    }
    const g = ghostByDay.get(key) || 0;
    const b = bufferByDay.get(key) || 0;
    const dots = `${g ? '<i class="dot-ghostpost" title="GhostPost reminder"></i>' : ""}${b ? '<i class="dot-buffer" title="Buffer scheduled"></i>' : ""}`;
    cells.push(
      `<button type="button" data-action="day" data-id="${key}" class="cal-day${other ? " other-month" : ""}${selectedDay === key ? " selected" : ""}" aria-pressed="${selectedDay === key}" aria-label="${key}${g || b ? `, ${g} GhostPost, ${b} Buffer` : ""}"><span class="cal-day-num">${num}</span>${dots ? `<span class="cal-dots">${dots}</span>` : ""}</button>`,
    );
  }
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return `<section class="panel schedule-cal-panel"><div class="section-row"><h2>${escape(label)}</h2><div class="actions">${button("‹ Prev", "schedule-prev-month", "", "subtle")}${button("Next ›", "schedule-next-month", "", "subtle")}${selectedDay ? button("Clear date", "clear-day", "", "text-button") : ""}</div></div><div class="schedule-legend"><span><i class="dot-ghostpost"></i>GhostPost reminders</span><span><i class="dot-buffer"></i>Buffer scheduled</span></div><div class="schedule-cal" role="grid" aria-label="Publishing calendar"><div class="cal-weekdays">${weekdays.map((d) => `<span>${d}</span>`).join("")}</div><div class="cal-grid">${cells.join("")}</div></div>${selectedDay ? `<p class="hint">Showing ${escape(selectedDay)} — pick another day or clear the date to see everything.</p>` : ""}</section>`;
}
function scheduleView() {
  const ghostDrafts = active(ws.drafts)
    .filter((d) => d.plannedAt)
    .sort((a, b) => (a.plannedAt || "").localeCompare(b.plannedAt || ""));
  const ghostTasks = active(ws.tasks)
    .filter((t) => t.plannedAt && t.state === "scheduled")
    .sort((a, b) => (a.plannedAt || "").localeCompare(b.plannedAt || ""));
  const bufferUpcoming = [
    ...new Map([...queue, ...history].map((p) => [p.id, p])).values(),
  ]
    .filter((p) => SCHEDULE_BUFFER_STATUSES.includes(p.status) && p.dueAt)
    .sort((a, b) => (a.dueAt || "").localeCompare(b.dueAt || ""));
  const inDay = (value?: string | null) =>
    !selectedDay || dateKey(value || "") === selectedDay;
  const shownDrafts = ghostDrafts.filter((d) => inDay(d.plannedAt));
  const shownTasks = ghostTasks.filter((t) => inDay(t.plannedAt));
  const shownBuffer = bufferUpcoming.filter((p) => inDay(p.dueAt));
  const ghostByDay = new Map<string, number>();
  const bufferByDay = new Map<string, number>();
  for (const d of ghostDrafts)
    ghostByDay.set(dateKey(d.plannedAt || ""), (ghostByDay.get(dateKey(d.plannedAt || "")) || 0) + 1);
  for (const t of ghostTasks)
    ghostByDay.set(dateKey(t.plannedAt || ""), (ghostByDay.get(dateKey(t.plannedAt || "")) || 0) + 1);
  for (const p of bufferUpcoming)
    bufferByDay.set(dateKey(p.dueAt || ""), (bufferByDay.get(dateKey(p.dueAt || "")) || 0) + 1);
  return `<div class="view-title"><div class="section-label">EVERYTHING LINED UP</div><h1>Schedule<span class="pink">.</span></h1><p>GhostPost reminders and Buffer's schedule in one place — pick a day on the calendar to filter both lists, and see what's coming next.</p></div>${scheduleCalendar(ghostByDay, bufferByDay)}<section class="panel"><div class="section-row"><h2>GhostPost scheduled</h2>${badge(shownDrafts.length + shownTasks.length + " scheduled")}</div><p class="hint">Reminder only — GhostPost does not publish for you. Open the item when the time comes and publish it yourself.</p>${shownDrafts.length || shownTasks.length ? shownDrafts.map((d) => `<article class="post-card"><div class="section-row"><h3>${escape(d.title)}</h3>${badge("Scheduled · " + date(d.plannedAt), "good")}</div><p class="post-text">${escape(d.text?.slice(0, 160))}</p><div class="actions">${button("Edit", "edit-draft", `data-id="${escape(d.id)}"`, "subtle")}${button("Post now", "prepare-draft", `data-id="${escape(d.id)}"`, "subtle")}</div></article>`).join("") + shownTasks.map(taskCard).join("") : `<p class="quiet">No GhostPost reminders scheduled${selectedDay ? " for this date" : ""}. Set a reminder date on a draft or a manual task.</p>`}</section><section class="panel"><div class="section-row"><h2>Buffer scheduled</h2>${badge(shownBuffer.length + " scheduled in Buffer")}</div><p class="hint">Posts scheduled in Buffer, not yet posted. They publish from Buffer itself.</p>${shownBuffer.length ? shownBuffer.map((p) => `<article class="post-card"><div class="section-row"><h3>${escape(bufferTitle(p) || "Media post")}</h3>${badge(p.status, p.status === "error" ? "bad" : "good")}</div><p class="post-text">${escape((p.text || "").slice(0, 160) || "Media-only post")}</p><small>${escape(channels.find((ch) => ch.id === p.channelId)?.name || p.channelId)} · Due ${escape(date(p.dueAt))}</small><div class="actions">${button("Prepare", "prepare-post", `data-id="${escape(p.id)}"`, "subtle")}</div></article>`).join("") : `<p class="quiet">No Buffer posts scheduled${selectedDay ? " for this date" : ""}. Schedule one in Buffer and refresh to see it here.</p>`}</section><section class="panel coming-soon"><span class="coming-soon-sticker">Coming soon</span><div class="section-row"><h2>Schedule posts on Buffer</h2>${badge("Coming soon")}</div><p>Pick a GhostPost draft, choose a time, and send it straight to Buffer's schedule — no more copying the post over by hand.</p><p class="hint">Not built yet: it needs the Buffer write permission. GhostPost's Buffer connection is read-only today, so enabling it means reconnecting Buffer with publishing permission. When it lands, this section becomes the form — date, time, channel, and a Send to Buffer button.</p><div class="actions"><a class="button subtle" href="#settings">View the Buffer connection ↗</a></div></section>`;
}
function historyView() {
  const posts = filtered(history);
  const groups = campaignGroups(posts).sort(
    (a, b) => postTime(b[0]) - postTime(a[0]),
  );
  return `<div class="view-title"><div class="section-label">A RECORD OF THE WORK</div><h1>Publishing history<span class="pink">.</span></h1><p>API-reported Buffer activity and your own manual completion records.</p></div>${filters()}<div class="actions">${button(refreshLabel("Refresh history"), "sync-history", refreshDisabled() ? "disabled" : "", "subtle")}</div>${posts.length ? groups.map((g) => campaignCard(g)).join("") : noData("No Buffer history loaded", historyLoaded ? "No records match your current filters." : "Refresh history to retrieve published and failed posts.")}${historyCursor ? button("Load more history", "more-history", busy ? "disabled" : "", "subtle wide") : ""}<div class="section-row"><h2>Manual posting log</h2><small>User-reported, never API-verified</small></div>${
    active(ws.tasks)
      .filter(
        (task) =>
          (!search ||
            [task.text, task.destinationName, task.notes]
              .join(" ")
              .toLowerCase()
              .includes(search.toLowerCase())) &&
          (!selectedDay ||
            dateKey(task.completedAt || task.createdAt || 0) === selectedDay),
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(taskCard)
      .join("") ||
    '<div class="panel quiet">No manual posting records yet.</div>'
  }`;
}
function bufferSetup() {
  if (statusError)
    return `<div class="setup-notice" role="status"><h3>Couldn’t check the Buffer setup</h3><p>GhostPost couldn’t verify its Buffer configuration just now — this is usually a brief connection problem, not missing credentials. ${escape(statusError)}</p><div class="actions">${button("Check setup again", "check-setup", busy ? "disabled" : "", "subtle")}</div></div>`;
  return `<div class="setup-notice" role="status"><h3>Finish connecting this deployment</h3><p>GhostPost is live, but the Buffer app credentials have not been added to Vercel yet. The deployment owner needs to finish these steps once.</p><ol><li>Add <code>BUFFER_CLIENT_ID</code> and <code>BUFFER_CLIENT_SECRET</code> as sensitive Production environment variables in <a href="https://vercel.com/xfactor21s-projects/ghostpost/settings/environment-variables" target="_blank" rel="noopener noreferrer">Vercel settings ↗</a>.</li><li>Add this redirect URL to the existing Buffer developer app:<code class="callback-url">https://ghostpost.planet-x.co/api/auth/buffer/callback</code>${button("Copy redirect URL", "copy-callback", "", "text-button")}</li><li>Redeploy GhostPost, then choose Connect Buffer.</li></ol><small>Use the existing client credentials. Keep them out of drafts, exports, and chat.</small></div>`;
}
const roadmap: { title: string; detail: string }[] = [
  {
    title: "Browser extension for automatic posting",
    detail:
      "A GhostPost companion extension that can fill in each platform's composer and publish for you, instead of copy-and-paste by hand. It needs per-site permissions and each platform's rules — the biggest next step.",
  },
  {
    title: "Per-platform caption adaptation",
    detail:
      "Captions shaped for each destination — character counts, hashtag style, link placement — instead of one caption pasted everywhere.",
  },
  {
    title: "Campaign merge / split",
    detail:
      "Merge two campaign cards that belong together, or split one apart, and remember the choice across syncs.",
  },
  {
    title: "First-run checklist",
    detail:
      "A short get-set-up list — connect Buffer, add destinations, complete a first post — so a new user always knows the next step.",
  },
  {
    title: "History filters & completion stats",
    detail:
      "Filter history by destination and date, plus a small stats row: posts completed this week, most-used destination.",
  },
  {
    title: "Draft templates",
    detail:
      "Starter templates — announcement, link share, behind-the-scenes, question — so a draft starts from structure, not a blank box.",
  },
  {
    title: "Keyboard shortcuts",
    detail:
      "N new draft, S sync, / search, Esc close, with a help overlay listing them.",
  },
];
// PWA install state, derived live: installed (standalone/fullscreen
// display mode or iOS standalone), a held beforeinstallprompt event
// (a real install button is possible), iOS (no prompt event exists —
// Share → Add to Home Screen is the only route), or anything else (the
// honest answer is the browser menu).
function installStatus(): "installed" | "prompt" | "ios" | "browser" {
  try {
    if (
      (navigator as Navigator & { standalone?: boolean }).standalone === true
    )
      return "installed";
    if (
      typeof matchMedia === "function" &&
      (matchMedia("(display-mode: standalone)").matches ||
        matchMedia("(display-mode: fullscreen)").matches)
    )
      return "installed";
  } catch {
    /* Fall through to the prompt/iOS checks. */
  }
  if (installPromptEvent) return "prompt";
  try {
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) return "ios";
  } catch {
    /* Fall through. */
  }
  return "browser";
}
function installPanel() {
  const status = installStatus();
  const body =
    status === "installed"
      ? `<p>GhostPost is installed on this device — it opens full screen from your home screen.</p>`
      : status === "prompt"
        ? `<p>Add GhostPost to your home screen. It opens full screen, with its own back button.</p><div class="actions">${button("Install GhostPost app", "install-app", "", "primary")}</div>`
        : status === "ios"
          ? `<p>On iPhone or iPad: tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. GhostPost will open full screen from your home screen.</p>`
          : `<p>Install from your browser menu — Chrome: ⋮ → Install GhostPost. Edge: … → Apps → Install GhostPost.</p>`;
  return `<section class="panel" id="install-panel"><div class="section-row"><h2>Install GhostPost app</h2>${badge(status === "installed" ? "Installed" : status === "prompt" ? "Ready to install" : "Not installed")}</div>${body}</section>`;
}
function settingsView() {
  const archived = (["drafts", "destinations", "tasks"] as const).flatMap(
    (kind) =>
      ws[kind].filter((item) => item.archived).map((item) => ({ kind, item })),
  );
  return `<div class="view-title"><div class="section-label">YOUR WORKSPACE, YOUR RULES</div><h1>Settings<span class="cyan">.</span></h1></div><section class="panel" id="profile-panel"><div class="section-row"><h2>Profile</h2>${badge(user ? "Signed in" : "Signed out", user ? "good" : "")}</div>${user ? `<form id="profile-form"><div class="form-grid">${field("Display name", "name", user.name || "", 'required maxlength="100"')}${field("Email", "email", user.email || "", "readonly", "email")}</div><p class="hint">Your display name shows in the header. Email is set by your sign-in provider — manage it in your Google account.</p><div class="actions"><button class="primary" ${busy ? "disabled" : ""}>Save name</button><a class="button subtle" href="https://myaccount.google.com/profile" target="_blank" rel="noopener noreferrer">Manage in your Google account ↗</a></div></form>` : "<p>Sign in to see your profile.</p>"}</section>${installPanel()}<section class="panel"><div class="section-row"><h2>Buffer connection</h2>${badge(linked ? (reconnect ? "Reconnect needed" : "Linked") : "Not linked", linked && !reconnect ? "good" : "")}</div><p>${escape(user?.email || user?.name || "Sign in to use a private GhostPost workspace.")}</p><small>Connected: ${connectedAt ? escape(date(connectedAt)) : "Not connected"}</small>${accountId ? `<p class="hint">Buffer account: ${escape(accountId)}</p>` : ""}${readonlyNote}${!configured ? bufferSetup() : ""}<div class="actions">${configured ? button(linked ? "Reconnect Buffer" : "Connect Buffer", "connect", busy ? "disabled" : "", "primary") : button("Check setup again", "check-setup", busy ? "disabled" : "", "subtle")}${button(refreshLabel("Refresh channels"), "sync", refreshDisabled() ? "disabled" : "", "subtle")}${linked ? button("Disconnect", "disconnect", busy ? "disabled" : "", "danger-button") : ""}${user ? button("Sign out", "signout", "", "text-button") : ""}</div>${organizations.length > 1 ? `<label>Buffer organization<select id="org">${organizations.map((org) => `<option value="${escape(org.id)}" ${org.id === organizationId ? "selected" : ""}>${escape(org.name)}</option>`).join("")}</select></label>` : ""}<p class="hint">Last successful sync: ${lastSync ? escape(date(lastSync)) : "Not synced yet"}. ${escape(syncError)}</p></section><section class="panel"><h2>Channels</h2>${channels.length ? channels.map((ch) => `<div class="channel"><span class="avatar">${url(ch.avatar) ? `<img src="${escape(url(ch.avatar))}" alt="" referrerpolicy="no-referrer" loading="lazy">` : escape(ch.service.slice(0, 2).toUpperCase())}</span><div><strong>${escape(ch.name)}</strong><small>${escape(ch.service)} · ${escape(ch.timezone)}</small></div>${badge(ch.isDisconnected ? "Disconnected" : ch.isLocked ? "Locked" : ch.isQueuePaused ? "Queue paused" : "Connected", ch.isDisconnected || ch.isLocked ? "bad" : "good")}<small>${ch.canScheduleInBuffer ? "Scheduling allowed in Buffer" : "Scheduling unavailable"}</small></div>`).join("") : '<p class="quiet">No channels loaded. Refresh after connecting Buffer.</p>'}</section><section class="panel"><h2>Manual destinations</h2><p>Reddit, personal profiles, communities, or any HTTPS destination. GhostPost never logs in to these sites for you.</p>${active(
    ws.destinations,
  )
    .map(
      (d) =>
        `<div class="destination"><div><span class="dest-icon" aria-hidden="true">${destinationIcon(d.platform || "Custom")}</span><strong>${escape(d.name)}</strong><small>${escape(d.platform)} · ${d.active === false ? "Inactive" : "Active"}</small><small>${escape(d.url)}</small></div><div class="actions">${button("Edit", "edit-destination", `data-id="${escape(d.id)}"`, "subtle")}${button("Archive", "archive", `data-kind="destinations" data-id="${escape(d.id)}"`, "text-button")}</div></div>`,
    )
    .join(
      "",
    )}<form id="destination-form"><h3>${destinationEditor.id ? "Edit destination" : "Add a destination"}</h3><div class="form-grid">${field("Destination name", "name", destinationEditor.name, 'required maxlength="100"')}<label>Platform<select name="platform" required>${platformOptions(destinationEditor.platform || "")}</select></label></div>${field("Destination URL", "url", destinationEditor.url, 'required maxlength="2048" placeholder="https://www.reddit.com/r/yourcommunity/"', "url")}${field("Preferred content format", "format", destinationEditor.format, 'maxlength="120"')}<label>Posting instructions<textarea name="instructions" rows="2" maxlength="2000">${escape(destinationEditor.instructions)}</textarea></label><label>Notes<textarea name="notes" rows="2" maxlength="2000">${escape(destinationEditor.notes)}</textarea></label><label class="check"><input type="checkbox" name="active" ${destinationEditor.active !== false ? "checked" : ""}> Active destination</label><div class="actions"><button class="primary" ${busy || !user ? "disabled" : ""}>Save destination</button>${button("Clear form", "new-destination", "", "text-button")}</div></form></section><section class="panel"><h2>Data & security</h2><p>Buffer credentials stay encrypted on the server. GhostPost data is scoped to your signed-in account. Disconnect clears stored credentials; revoke the grant in Buffer settings to remove upstream authorization.</p><p class="hint">This alpha supports up to 100 records per collection and 220 KB per workspace. Export includes your drafts, destinations and manual records, without credentials.</p><div class="actions">${button("Export workspace JSON", "export", !user ? "disabled" : "", "subtle")}${button("Import workspace JSON", "import", !user || busy ? "disabled" : "", "subtle")}${button("Reload workspace", "reload-workspace", !user || busy ? "disabled" : "", "subtle")}<a class="button subtle" href="/privacy" target="_blank" rel="noopener noreferrer">Privacy policy ↗</a></div><h3>Recoverable archive</h3>${archived.map(({ kind, item }) => `<div class="archive-row"><span>${escape(item.title || item.name || item.destinationName)} <small>(${kind})</small></span>${button("Restore", "restore", `data-kind="${kind}" data-id="${escape(item.id)}"`, "text-button")}</div>`).join("") || '<p class="quiet">Archive is empty.</p>'}</section><section class="panel planetx-panel"><div class="planetx-head"><span class="planetx-mark large" aria-hidden="true">${planetXMark}</span><div><h2>Planet X</h2><p>planet.X is an independent software studio and music label run by Chris Frerking (xFactor) — apps and loud music. GhostPost is one of its apps.</p></div></div><div class="actions"><a class="button primary" href="https://planet-x.co" target="_blank" rel="noopener noreferrer">Visit planet-x.co ↗</a><a class="button subtle" href="https://www.planet-x.co/apps" target="_blank" rel="noopener noreferrer">Explore the App Lab ↗</a></div></section><section class="panel"><h2>Roadmap — what's next</h2><p>Concepts for what comes next — ideas under consideration, not promises and not shipped.</p><ol class="roadmap">${roadmap.map((item) => `<li><strong>${escape(item.title)}</strong><span>${escape(item.detail)}</span></li>`).join("")}</ol></section>`;
}
function preparePanel() {
  if (!prepare) return "";
  const available = active(ws.destinations).filter(
    (d) => d.active !== false,
  );
  const selected = available.filter((d) => prepareDestinationIds.has(d.id));
  // Guidance shows the first selected destination (or the first available
  // one as a preview before anything is checked).
  const dest = selected[0] || available[0];
  // Same prefill as the batch dialog: the stored URL goes through
  // shareLaunch, so a Reddit/Threads/Pinterest destination opens prefilled
  // here too instead of as a bare link.
  const launchUrl = dest?.url || prepare.destinationUrl;
  const launch = launchUrl
    ? launchFor(
        { url: launchUrl },
        prepare.text || "",
        firstImageMediaUrl(taskSourcePost),
      )
    : null;
  return `<dialog open id="manual-dialog" aria-labelledby="manual-title"><div class="section-row"><div><span class="section-label">THE HUMAN LAST MILE</span><h2 id="manual-title">Prepare a cross-post</h2></div>${button("Close", "close-prepare", 'aria-label="Close manual cross-post"', "subtle")}</div><p class="hint">1. Review → 2. Check every destination → 3. Copy → 4. Open destinations → 5. Publish manually → 6. Return and mark complete.</p>${message ? `<div class="notice" role="alert">${escape(message)}</div>` : ""}${taskSourcePost ? mediaPreview(taskSourcePost) : prepare.sourcePostId ? '<p class="hint">Source media will load when Buffer is connected.</p>' : ""}<form id="manual-form"><div class="dest-checklist-wrap"><span class="dest-listbox-label" id="dest-checklist-label">Destinations — check all that apply</span><div class="dest-checklist" role="group" aria-labelledby="dest-checklist-label">${available
    .map(
      (d) =>
        `<label class="check dest-option${prepareDestinationIds.has(d.id) ? " selected" : ""}"><input type="checkbox" data-prepare-dest="${escape(d.id)}" ${prepareDestinationIds.has(d.id) ? "checked" : ""}><span class="dest-icon" aria-hidden="true">${destinationIcon(d.platform || "Custom")}</span><span>${escape(d.name)}</span><small>${escape(d.platform)}</small></label>`,
    )
    .join(
      "",
    )}</div></div>${!available.length ? `<p>Add a destination in Settings first.</p>${button("Open Settings", "destinations", "", "subtle")}` : ""}${dest ? `<div class="notice"><strong>${escape(dest.format || "Destination guidance")}</strong><p>${escape(dest.instructions || "Review this destination’s current posting rules before publishing.")}</p><small>${escape(dest.notes)}</small></div>` : ""}<label>Destination-specific copy<textarea name="text" rows="7" required maxlength="10000">${escape(prepare.text)}</textarea></label><small id="manual-count">${prepare.text?.length || 0} characters</small>${field("Published URL (optional)", "resultUrl", prepare.resultUrl, 'maxlength="2048"', "url")}<label>Completion notes<textarea name="notes" rows="2" maxlength="2000">${escape(prepare.notes)}</textarea></label><div class="actions">${button("Copy caption", "copy-task", "", "subtle")}${launch ? button(selected.length > 1 ? `Open ${selected.length} selected ↗` : launch.prefilled ? "Open prefilled composer ↗" : "Open posting page ↗", "prepare-open", "", "subtle") : link(launchUrl, "Open destination")}<button class="primary" ${busy || !user ? "disabled" : ""}>Save ${selected.length > 1 ? selected.length + " " : ""}manual task${selected.length === 1 ? "" : "s"}</button></div>${prepare.id ? `<div class="completion"><label class="check"><input type="checkbox" name="confirmed" id="manual-confirm"> I published this myself and want to record completion.</label>${button(prepare.state === "complete" ? "Reopen task" : "Mark complete", "complete-task", busy ? "disabled" : "", "subtle")}<p class="hint">Completion is your report, not confirmation from the social platform.</p></div>` : '<p class="hint">Save this task before recording completion.</p>'}</form></dialog><div class="modal-backdrop"></div>`;
}
function insightsPanel() {
  const pending = active(ws.tasks).filter((t) => t.state !== "complete").length;
  const completed = active(ws.tasks).filter(
    (t) => t.state === "complete",
  ).length;
  const next = nextCampaignPost();
  return `<aside class="insights" aria-label="Mission intelligence"><span class="section-label">✦ LIVE INTELLIGENCE</span><h2>Signal check<span class="cyan">.</span></h2><div class="health"><span class="dot ${linked && !reconnect ? "healthy" : "danger"}"></span><strong>${linked && !reconnect ? "Buffer linked" : reconnect ? "Reconnect needed" : "Buffer offline"}</strong><small>${lastSync ? "Last sync " + escape(date(lastSync)) : "No verified sync yet"}</small></div><div class="metric-grid"><div><strong>${channels.length}</strong><span>Channels loaded</span></div><div><strong>${queue.length}</strong><span>Queue loaded</span></div><div><strong>${pending}</strong><span>Manual pending</span></div><div><strong>${completed}</strong><span>User-completed</span></div></div><div class="panel inset"><h3>Next signal</h3>${next ? `<p>${escape((next.text || "").slice(0, 125))}</p>${button("Prepare next ↗", "next-buffer", "", "primary")}` : `<p>${linked ? "Refresh your queue to find the next post." : "Connect Buffer to activate your publishing radar."}</p>`}</div><div class="footnote"><span class="dot"></span><p>Real Buffer data only. Manual completions are user-reported.</p></div></aside>`;
}
function dock() {
  return `<div class="smart-dock" role="toolbar" aria-label="Quick actions">${dockButton(dockIcons.home, "Home", "today", 'aria-label="Go home"')}${dockButton(dockIcons.next, "Next post", "next-buffer", (!linked || !queue.length ? "disabled " : "") + 'aria-label="Prepare next Buffer post"', "dock-primary")}${dockButton(dockIcons.draft, "Draft", "new", 'aria-label="Write a draft"')}${dockButton(dockIcons.sync, "Sync", "sync", (!linked || busy || syncBackedOff() ? "disabled " : "") + 'aria-label="Sync Buffer"')}${dockButton(dockIcons.guide, "Guide", "coach-open", 'aria-label="Open guide"')}${guideHintPanel()}</div>`;
}
function render() {
  if (booting) return;
  const focus = document.activeElement as HTMLInputElement | null;
  const focusId = focus?.id;
  const selection = focus?.selectionStart;
  const showBack =
    view !== "today" || profileMenuOpen || coachVisible || batchPost || prepare;
  app.innerHTML = `<header class="topbar">${showBack ? `<button type="button" class="app-back" data-action="app-back" aria-label="Go back">${backIcon}</button>` : ""}<a href="#today" class="wordmark"><span class="brand-ghost">${ghost}</span><span>Ghost<span class="pink">Post</span><small>by planet.X <b>✕</b> <i>v0.4.0 · alpha</i></small></span></a><nav aria-label="Workspace">${navigation()}</nav><div class="account">${badge(linked ? "Buffer connected" : configured ? "Buffer not connected" : "Buffer setup needed", linked ? "good" : "")}<div class="profile-menu-wrap">${button(user ? escape(user.name?.split(" ")[0] || "Account") : "Sign in", user ? "profile-menu" : "signin", busy ? "disabled" : "", "subtle")}${profileMenuOpen && user ? profileMenu() : ""}</div>${themeToggle()}</div><a class="planetx-link" href="https://www.planet-x.co/apps" target="_blank" rel="noopener noreferrer" aria-label="planet.X App Lab — try more apps from planet.X"><span class="planetx-mark" aria-hidden="true">${planetXMark}</span><span class="planetx-word">planet<span class="pink">.X</span><small>App Lab</small></span></a></header>${!user ? `<div class="signin-banner"><span><strong>Your publishing flow starts here.</strong> Sign in for private drafts, destinations and Buffer activity.</span>${button("Sign in to GhostPost", "signin", busy ? "disabled" : "", "primary")}</div>` : ""}${message ? `<div class="alert" role="alert"><span>${escape(message)}</span>${button("Dismiss", "dismiss", "", "text-button")}</div>` : ""}${updateAvailable ? `<div class="alert update-alert" role="alert"><span>A new GhostPost version is available.</span>${button("Reload to update", "reload-app", "", "text-button")}</div>` : ""}${!navigator.onLine ? '<div class="alert">You’re offline. Keep this page open to preserve unsaved text. Saving and Buffer sync need a connection.</div>' : ""}<div class="workspace">${timeline()}<main id="main" tabindex="-1">${{ today: todayView, queue: queueView, composer: composerView, history: historyView, settings: settingsView, workshop: workshopView, buffer: bufferView, schedule: scheduleView }[view]()}</main>${insightsPanel()}</div>${dock()}${preparePanel()}${batchPanel()}${coachPanel()}`;  if (
    focusId &&
    [
      "search",
      "draft-search",
      "channel-filter",
      "status-filter",
      "day-picker",
    ].includes(focusId)
  ) {
    const target = document.getElementById(focusId) as HTMLInputElement | null;
    target?.focus();
    if (
      target &&
      ["search", "draft-search"].includes(focusId) &&
      selection !== null &&
      selection !== undefined
    )
      target.setSelectionRange(selection, selection);
  }
  const dialog =
    document.querySelector<HTMLDialogElement>("#manual-dialog") ||
    document.querySelector<HTMLDialogElement>("#batch-dialog");
  if (dialog && !dialog.matches(":modal")) {
    dialog.close();
    dialog.showModal();
  }
  // Reconcile the back-button history layers with the layers actually open.
  syncLayers();
}
async function save(
  kind: keyof Pick<Workspace, "drafts" | "destinations" | "tasks">,
  item: Item,
) {
  if (!user) throw new Error("Sign in to save your workspace.");
  await verifyAccount();
  const id = item.id || crypto.randomUUID();
  const response = await api.put(`/api/workspace/${kind}/${id}`, {
    ...item,
    revision: ws.revision,
  });
  ws = response.data;
  return ws[kind].find((record) => record.id === id)!;
}
async function loadWorkspace() {
  ws = (await api.get("/api/workspace")).data;
}
async function loadConnection() {
  const result = (await api.get("/api/buffer/me")).data;
  linked = result.connected;
  reconnect = result.reconnectRequired;
  connectedAt = result.connectedAt;
  lastSync = result.sync?.syncedAt || null;
  syncError = result.lastError?.message || "";
}
async function sync(mode: "channels" | "queue" | "history", more = false) {
  if (!linked) throw new Error("Connect Buffer in Settings first.");
  // One flight per mode: a second caller while a sync is running shares
  // the in-flight request instead of hitting Buffer again. Pagination
  // ("more") is its own flight — it fetches the next page, not a re-sync.
  const flightKey = mode + ":" + (more ? "more" : "fresh");
  const inFlight = syncFlights.get(flightKey);
  if (inFlight) return inFlight;
  // A manual Refresh always refreshes: no client-side fresh-window skip.
  // (Round 7 first cut had a 20s skip — it broke legitimate refreshes,
  // e.g. refreshing right after a new post landed in Buffer, and the
  // existing tests expect a manual refresh to actually hit Buffer.)
  // Rapid repeats are still safe: concurrent callers share this flight,
  // the run() busy guard serialises clicks, and the server has its own
  // 4s per-mode cooldown (handled as benign below).
  const flight = (async () => {
    try {
      const result = (
        await api.post("/api/buffer/sync", {
          mode,
          organizationId,
          after: more ? (mode === "queue" ? queueCursor : historyCursor) : "",
        })
      ).data;
      organizations = result.organizations;
      organizationId = result.organizationId || "";
      accountId = result.accountId || "";
      if (mode === "channels") channels = result.channels || [];
      else {
        const old = more ? (mode === "queue" ? queue : history) : [];
        const records = [
          ...new Map(
            [...old, ...(result.posts || [])].map((post: Post) => [
              post.id,
              post,
            ]),
          ).values(),
        ] as Post[];
        const cursor = result.pageInfo?.hasNextPage
          ? result.pageInfo.endCursor || ""
          : "";
        if (mode === "queue") {
          queue = records;
          queueCursor = cursor;
          queueLoaded = true;
        } else {
          history = records;
          historyCursor = cursor;
          historyLoaded = true;
        }
      }
      lastSync = result.syncedAt;
      syncError = "";
      syncBackoffUntil = 0;
      saveBufferCache();
      toast("Buffer " + mode + " synchronized.");
    } catch (err) {
      // The server's own 4s per-mode cooldown: a repeat sync this soon
      // is refused, not a failure — the data on screen is current, so
      // this neither sets syncError nor throws into the stale path.
      // Both cooldown wordings are benign: "Please wait a moment" is
      // the per-mode refusal, "A request is already running" is the
      // concurrent-flight refusal (two tabs, or a retry landing on a
      // sync that is still in flight). The second wording used to fall
      // through as a sync failure.
      if (
        /please wait a moment|a request is already running/i.test(
          errorMessage(err),
        )
      ) {
        toast("Please wait a moment before retrying.");
        return;
      }
      syncError = errorMessage(err);
      throw err;
    }
  })();
  syncFlights.set(flightKey, flight);
  try {
    await flight;
  } finally {
    syncFlights.delete(flightKey);
  }
}
async function refreshBuffer(
  opts: {
    onlyModes?: ("channels" | "queue" | "history")[];
    skipLoadedChannels?: boolean;
  } = {},
) {
  const modes = opts.onlyModes || (["channels", "queue", "history"] as const);
  const failures: {
    mode: "channels" | "queue" | "history";
    message: string;
    code: string;
    retryAfterSeconds: number;
  }[] = [];
  const failedModes: ("channels" | "queue" | "history")[] = [];
  for (const mode of modes) {
    // No early exit when organizationId is unknown: the server falls
    // back to the account's first organization, so queue and history
    // can succeed even when the channels sync failed. Round 8 broke
    // out of this loop, so a fresh browser whose channels sync failed
    // never attempted queue or history at all — and its retries only
    // ever re-ran channels.
    // Channels change rarely: an automatic refresh (boot, retry) does not
    // re-fetch them when they are already loaded. A manual Refresh and an
    // org switch always fetch them. (Round 8: one full refresh cost 3 mode
    // calls x 2 GraphQL each against Buffer's 150-requests / 15-min Free
    // budget; the capture session burned it and the retries re-burned it.)
    if (mode === "channels" && opts.skipLoadedChannels && channels.length > 0)
      continue;
    try {
      await sync(mode);
    } catch (err) {
      failures.push({
        mode,
        message: errorMessage(err),
        code: errorCode(err),
        retryAfterSeconds: errorRetryAfterSeconds(err),
      });
      failedModes.push(mode);
    }
  }
  if (failures.length) {
    // Classification is by the server's error code, never by message
    // text (see errorCode). A dead token is now distinguishable from a
    // rate limit: it surfaces the reconnect prompt immediately instead
    // of waiting for the next boot's loadConnection to notice.
    const rateLimited = failures.some(
      (f) => f.code === "BUFFER_SYNC_RATE_LIMITED",
    );
    const authFailed = failures.some((f) =>
      [
        "BUFFER_ACCESS_REVOKED",
        "BUFFER_REFRESH_UNCONFIRMED",
        "BUFFER_CONNECTION_REQUIRED",
        "BUFFER_CONNECTION_EXPIRED",
      ].includes(f.code),
    );
    const retryAfterSeconds = Math.max(
      0,
      ...failures.map((f) => f.retryAfterSeconds),
    );
    const retryScheduled = rateLimited
      ? armSyncRetry(failedModes, retryAfterSeconds)
      : false;
    const hasData =
      channels.length > 0 || queue.length > 0 || history.length > 0;
    // A failed sync never wipes what is already on screen: the in-memory
    // lists (and the localStorage cache) stay, and the failure surfaces
    // as a stale notice instead of empty states.
    if (authFailed) {
      reconnect = true;
      syncError =
        "Buffer needs reconnecting — your authorization expired or was revoked. Reconnect Buffer in Settings.";
      throw new Error(syncError);
    }
    // The old wording promised the limit "clears in a few minutes".
    // That is only true for the 15-minute window. Buffer's OAuth app
    // client gets 110 requests / 15 min, 525 / 24 h (one authorized
    // user), so a spent daily budget stays hot for hours — the banner
    // that never cleared on Dec 2, 00:23–00:32 was exactly that. Say
    // what is known (Buffer's own reset delay when the server got it)
    // and never promise minutes.
    const resetNote = rateLimited
      ? retryAfterSeconds > 0
        ? ` Buffer says the limit resets in ${formatResetTime(retryAfterSeconds)} — it can take a while to clear if the daily budget is spent.`
        : " Buffer's limit can take a while to clear — up to a day if the daily budget is spent."
      : "";
    const retryNote = rateLimited
      ? retryScheduled
        ? " Retrying automatically."
        : " Automatic retries are paused — tap Refresh to try again."
      : " Refresh again in a moment.";
    if (hasData) {
      syncError =
        "Buffer sync failed" +
        (rateLimited ? " (rate limit)" : "") +
        " — showing your last synced posts from " +
        (lastSync ? date(lastSync) : "an earlier sync") +
        "." +
        resetNote +
        retryNote;
      throw new Error(syncError);
    }
    // No data at all (fresh browser, cache never populated): the old
    // "Buffer sync partly failed" wording must never reach the user — it
    // is what the owner saw on Dec 1, 23:31, on a desktop tab whose
    // cache had never been saved because every sync had hit the limit.
    // The app shows the honest no-data state and keeps retrying.
    syncError =
      "Buffer sync failed" +
      (rateLimited ? " (rate limit)" : "") +
      " — no posts loaded yet." +
      resetNote +
      retryNote +
      " Your posts will appear once the sync succeeds.";
    throw new Error(syncError);
  }
  syncRetryCount = 0;
  syncEpoch += 1;
}
async function verifyAccount() {
  const current = await auth.getUser();
  if (current?.userId !== user?.userId) {
    ws = emptyWorkspace();
    batchPost = null;
    taskSourcePost = null;
    batchText = {};
    mediaSelected.clear();
    selectedCampaignVersion.clear();
    channels = [];
    queue = [];
    history = [];
    editor = { id: "", title: "", text: "" };
    prepare = null;
    prepareDestinationIds = new Set();
    profileMenuOpen = false;
    workshopEditor = { id: "", title: "", text: "", platform: "general" };
    workshopDirty = false;
    dirty = false;
    app.innerHTML =
      '<main class="boot" role="status">Account changed. Restoring your workspace…</main>';
    location.reload();
    throw new Error("Your account changed. Reloading the workspace.");
  }
}
function navigate(next: View) {
  if (view !== next) {
    search = "";
    statusFilter = "";
  }
  location.hash = next;
  view = next;
  render();
}
// --- Back-button history layers (PWA) ---
// Dialogs and the guide are overlays, not views, so they get a history
// entry each while open. Reconciliation runs at the end of render(), after
// the synchronous open/close dance has settled — that is what keeps the
// bulk-prepare walk (close one dialog, open the next in the same task)
// from racing the history step.
function desiredLayers(): string[] {
  const layers: string[] = [];
  if (prepare) layers.push("prepare");
  if (batchPost) layers.push("batch");
  if (coachVisible) layers.push("guide");
  return layers;
}
function historyApi() {
  // window.history explicitly: the module's own `history` is the Buffer
  // history records (Post[]), which shadows the global.
  try {
    return typeof window !== "undefined" &&
      window.history &&
      typeof window.history.pushState === "function" &&
      typeof window.history.back === "function" &&
      typeof window.history.replaceState === "function"
      ? window.history
      : null;
  } catch {
    return null;
  }
}
function syncLayers() {
  const api = historyApi();
  const desired = desiredLayers();
  if (!api) {
    // No History API (tests, old browsers): keep the in-memory stack in
    // step so the in-app back button still walks the layers.
    layerStack = desired;
    layerEntryCurrent = desired.length > 0;
    return;
  }
  // Pop layers that are no longer open, top first, down to the common prefix.
  let prefix = 0;
  while (
    prefix < layerStack.length &&
    prefix < desired.length &&
    layerStack[prefix] === desired[prefix]
  )
    prefix++;
  while (layerStack.length > prefix) {
    const name = layerStack[layerStack.length - 1];
    layerStack.pop();
    if (
      api.state &&
      (api.state as { gpLayer?: string }).gpLayer === name
    ) {
      // Our entry is still the current one: step back out of it. The
      // popstate this queues is swallowed in turn (see the listener), so
      // it does not close anything else. Count it — several closes can
      // queue before their popstates arrive.
      try {
        api.back();
        programmaticBacks += 1;
      } catch {
        /* The layer is closed; its entry is best-effort. */
      }
    }
    layerEntryCurrent = false;
  }
  // Push entries for newly opened layers.
  for (let i = layerStack.length; i < desired.length; i++) {
    const name = desired[i];
    try {
      api.pushState({ gpLayer: name }, "");
      layerEntryCurrent = true;
    } catch {
      /* The layer is open; its entry is best-effort. */
    }
    layerStack.push(name);
  }
}
// Close one layer's state without touching history — used when the history
// entry is already gone (a real back press). Returns false when the user
// cancels a discard confirm; the caller must then restore the layer's
// history entry.
function closeLayerState(name: string): boolean {
  if (name === "prepare") {
    if (
      !confirm(
        "Close this task editor? Unsaved task changes will be discarded.",
      )
    )
      return false;
    prepare = null;
    taskSourcePost = null;
    maybeOpenPendingGuide();
    return true;
  }
  if (name === "batch") {
    if (batchDirty && !confirm("Discard your unsaved destination edits?"))
      return false;
    finishBatchDialog();
    maybeOpenPendingGuide();
    return true;
  }
  if (name === "guide") {
    dismissCoach();
    return true;
  }
  return true;
}
// Quiet clipboard write: true when the text reached the clipboard. The
// write itself is invoked synchronously when this is called, so callers must
// call it (not await it) inside the click handler, before window.open() —
// clipboard writes need transient user activation, and opening the tab
// spends it. Safari is strictest: any await before the write rejects.
async function copyQuiet(value = ""): Promise<boolean> {
  if (!value.trim()) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
async function copy(value = "") {
  if (!value.trim()) {
    toast("Add some content first.");
    return;
  }
  if (await copyQuiet(value))
    toast("Caption copied. Publish manually at your destination.");
  else
    toast("Clipboard unavailable. Select the caption and copy it manually.");
}
function openPrepare(item: Item, ref: string) {
  message = "";
  if (taskSourcePost?.id !== item.sourcePostId) taskSourcePost = null;
  prepare = {
    id: "",
    text: item.text || "",
    contentRef: ref,
    sourcePostId: item.sourcePostId,
    sourceChannelId: item.sourceChannelId,
    sourceAssetKeys: item.sourceAssetKeys,
    notes: "",
    resultUrl: "",
    destinationId: item.destinationId || "",
  };
  prepareDestinationIds = new Set(
    item.destinationId ? [item.destinationId] : [],
  );
  render();
  const selectedOption = document.querySelector<HTMLElement>(
    "#manual-form .dest-option.selected input",
  );
  if (selectedOption) selectedOption.focus();
  else
    document
      .querySelector<HTMLElement>("#manual-form .dest-checklist")
      ?.focus();
}
async function saveDraft() {
  editor = await save("drafts", {
    ...editor,
    plannedAt: editor.plannedAt ? new Date(editor.plannedAt).toISOString() : "",
  });
  dirty = false;
  toast("Draft saved to your GhostPost account.");
}
app.addEventListener("input", (event) => {
  const target = event.target as HTMLInputElement;
  const form = target.closest("form")?.id;
  if (form === "composer-form") {
    editor = { ...editor, [target.name]: target.value };
    dirty = true;
    const count = document.getElementById("char-count");
    if (count)
      count.textContent = `${editor.text?.length || 0} / 10,000 characters · unsaved`;
    const preview = document.getElementById("content-preview");
    if (preview)
      preview.textContent = editor.text || "Your words will appear here.";
  }
  if (form === "destination-form")
    destinationEditor = {
      ...destinationEditor,
      [target.name]: target.type === "checkbox" ? target.checked : target.value,
    };
  if (form === "workshop-form") {
    workshopEditor = { ...workshopEditor, [target.name]: target.value };
    workshopDirty = true;
    const count = document.getElementById("workshop-char-count");
    if (count)
      count.textContent = `${workshopEditor.text?.length || 0} / 10,000 characters · unsaved`;
    // The action buttons are rendered disabled until there is text; typing
    // does not re-render (that would steal focus), so flip them in place.
    const hasText = !!workshopEditor.text?.trim();
    for (const action of ["workshop-post-now", "workshop-schedule"]) {
      const button = document.querySelector<HTMLButtonElement>(
        `[data-action="${action}"]`,
      );
      if (button) button.disabled = !user || busy || !hasText;
    }
  }
  if (target.dataset.scheduleAt) {
    bufferScheduleAt.set(target.dataset.scheduleAt, target.value);
  }
  if (target.dataset.batchCopy) {
    batchText[target.dataset.batchCopy] = target.value;
    batchDirty = true;
    // The caption changed after it was copied: drop the checkmark. No
    // re-render here (typing must keep focus) — remove the mark in place.
    copiedDestinations.delete(target.dataset.batchCopy);
    document
      .querySelector(
        `[data-copied-mark="${CSS.escape(target.dataset.batchCopy)}"]`,
      )
      ?.remove();
  }
  if (form === "manual-form" && prepare && target.name !== "confirmed") {
    prepare = { ...prepare, [target.name]: target.value };
    const count = document.getElementById("manual-count");
    if (count) count.textContent = `${prepare.text?.length || 0} characters`;
  }
  if (target.id === "search" || target.id === "draft-search") {
    search = target.value;
    render();
  }
});
app.addEventListener("change", (event) => {
  const queueTarget = event.target as HTMLInputElement;
  if (queueTarget.dataset.queueSelect) {
    queueTarget.checked
      ? queueSelected.add(queueTarget.dataset.queueSelect)
      : queueSelected.delete(queueTarget.dataset.queueSelect);
    render();
    return;
  }
  if (queueTarget.dataset.queueSelectGroup) {
    const group = visibleGroups().find(
      (g) => groupKey(g) === queueTarget.dataset.queueSelectGroup,
    );
    if (group) {
      const all = group.every((p) => queueSelected.has(p.id));
      for (const p of group)
        all ? queueSelected.delete(p.id) : queueSelected.add(p.id);
    }
    render();
    return;
  }
  const mediaTarget = event.target as HTMLInputElement;
  if (mediaTarget.dataset.mediaPost && mediaTarget.dataset.mediaKey) {
    const source = [...queue, ...history, batchPost, taskSourcePost].find(
      (p) => p?.id === mediaTarget.dataset.mediaPost,
    );
    if (source) {
      const selected =
        mediaSelected.get(source.id) ||
        new Set(source.assets?.map((a) => a.key));
      mediaTarget.checked
        ? selected.add(mediaTarget.dataset.mediaKey)
        : selected.delete(mediaTarget.dataset.mediaKey);
      mediaSelected.set(source.id, selected);
      if (batchPost?.id === source.id) batchDirty = true;
      if (prepare?.sourcePostId === source.id)
        prepare.sourceAssetKeys = [...selected];
    }
    return;
  }

  const target = event.target as HTMLInputElement;
  if (target.dataset.batchSelect)
    batchSelected = target.checked
      ? [...new Set([...batchSelected, target.dataset.batchSelect])]
      : batchSelected.filter((x) => x !== target.dataset.batchSelect);
  if (target.dataset.prepareDest) {
    // Multi-destination selection for the prepare dialog: toggle the set,
    // keep prepare.destinationId on the first selected (the completion
    // flow stays per-task), re-render so the Save/Open labels and the
    // guidance notice follow the selection, then restore focus.
    const destId = target.dataset.prepareDest;
    target.checked
      ? prepareDestinationIds.add(destId)
      : prepareDestinationIds.delete(destId);
    if (prepare) {
      const first = [...prepareDestinationIds][0] || "";
      prepare = { ...prepare, destinationId: first };
    }
    render();
    document
      .querySelector<HTMLElement>(
        `[data-prepare-dest="${CSS.escape(destId)}"]`,
      )
      ?.focus();
    return;
  }
  if (target.id === "channel-filter") {
    channelFilter = target.value;
    render();
  }
  if (target.id === "status-filter") {
    statusFilter = target.value;
    render();
  }
  if (target.id === "day-picker") {
    selectedDay = target.value;
    render();
  }
  if (target.id === "org")
    void run(async () => {
      organizationId = target.value;
      channels = [];
      queue = [];
      history = [];
      queueCursor = "";
      historyCursor = "";
      queueLoaded = false;
      historyLoaded = false;
      selectedCampaignVersion.clear();
      mediaSelected.clear();
      // The old org's cache must not be restored as this org's data.
      clearBufferCache();
      await refreshBuffer();
    });
});
app.addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  if (!form.reportValidity()) return;
  // Read the profile name now: run() re-renders before the action, which
  // would wipe the typed value out of the re-created input.
  const profileName =
    form.id === "profile-form"
      ? String(
          document.querySelector<HTMLInputElement>(
            '#profile-form input[name="name"]',
          )?.value || "",
        ).trim()
      : "";
  void run(async () => {
    if (form.id === "composer-form") await saveDraft();
    if (form.id === "profile-form") {
      if (!profileName) throw new Error("Enter a display name.");
      await auth.updateName(profileName);
      if (user) user = { ...user, name: profileName };
      toast("Display name updated.");
    }
    if (form.id === "destination-form") {
      await save("destinations", destinationEditor);
      destinationEditor = {
        id: "",
        name: "",
        platform: "Reddit",
        active: true,
      };
      toast("Destination saved.");
    }
    if (form.id === "manual-form" && prepare) {
      const selected = active(ws.destinations).filter((d) =>
        prepareDestinationIds.has(d.id),
      );
      if (!selected.length)
        throw new Error("Select at least one destination.");
      let lastSaved: Item | null = null;
      for (const dest of selected) {
        const existing = ws.tasks.find(
          (t) =>
            t.contentRef === prepare!.contentRef &&
            t.destinationId === dest.id &&
            t.state !== "complete" &&
            !t.archived,
        );
        lastSaved = await save("tasks", {
          ...prepare,
          id:
            existing?.id ||
            (selected.length === 1 ? prepare.id : ""),
          destinationId: dest.id,
          destinationName: dest.name,
          destinationUrl: dest.url,
        });
      }
      prepare = lastSaved;
      toast(
        `Saved ${selected.length} manual task${selected.length === 1 ? "" : "s"}. No content was published.`,
      );
    }
  });
});
app.addEventListener(
  "cancel",
  (event) => {
    const dialog = event.target as HTMLDialogElement;
    if (dialog.id === "batch-dialog") {
      event.preventDefault();
      if (!batchDirty || confirm("Discard your unsaved destination edits?")) {
        finishBatchDialog();
        maybeOpenPendingGuide();
        render();
      }
    }
    if (dialog.id === "manual-dialog") {
      event.preventDefault();
      if (
        confirm("Close this task editor? Unsaved changes will be discarded.")
      ) {
        prepare = null;
        taskSourcePost = null;
        maybeOpenPendingGuide();
        render();
      }
    }
  },
  true,
);
app.addEventListener(
  "error",
  (event) => {
    const target = event.target as HTMLElement;
    if (target.matches("[data-buffer-thumb]")) {
      // Grid thumbnails load Buffer's public URL first; if that fails,
      // retry once through the app's media proxy (which re-fetches the
      // post, so a fresh thumbnail URL is tried). If that fails too, the
      // tile degrades to an honest empty state — never a fake thumbnail.
      const img = target as HTMLImageElement;
      const proxy = img.dataset.proxySrc;
      if (proxy && !img.dataset.proxyTried) {
        img.dataset.proxyTried = "1";
        img.src = proxy;
        return;
      }
      const tile = img.closest(".buffer-thumb");
      if (tile) {
        tile.classList.add("buffer-thumb-empty");
        tile.innerHTML = "<span>Thumbnail unavailable</span>";
      }
      return;
    }
    if (target.matches("[data-media-preview],.media-attachment video")) {
      // Direct URL first; retry once through the media proxy before giving
      // up and showing the "Preview unavailable" note.
      const media = target as HTMLImageElement | HTMLVideoElement;
      const proxy = media.dataset.proxySrc;
      if (proxy && !media.dataset.proxyTried) {
        media.dataset.proxyTried = "1";
        media.src = proxy;
        return;
      }
      target.setAttribute(
        "aria-label",
        "Preview unavailable. Try Refresh source media or Open source.",
      );
      const parent = target.closest(".media-attachment");
      if (parent && !parent.querySelector(".media-error"))
        parent.insertAdjacentHTML(
          "beforeend",
          '<small class="media-error">Preview unavailable. Refresh source media or open its source.</small>',
        );
    }
  },
  true,
);
app.addEventListener("click", (event) => {
  const target = (event.target as Element).closest<HTMLElement>(
    "[data-action]",
  );
  if (!target) return;
  const confirmed = Boolean(
    document.querySelector<HTMLInputElement>("#manual-confirm")?.checked,
  );
  const action = target.dataset.action;
  const id = target.dataset.id;
  const kind = target.dataset.kind as "drafts" | "destinations" | "tasks";
  const post = [...queue, ...history].find((item) => item.id === id);
  if (action === "theme-toggle") {
    theme = theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* Theme preference is optional. */
    }
    document.documentElement.dataset.theme = theme;
    syncThemeColor();
    render();
    return;
  }
  // In-app back button: one step back — top layer first, then the previous
  // view, and home when there is no in-app history behind this view.
  if (action === "app-back") {
    if (profileMenuOpen) {
      profileMenuOpen = false;
      render();
      return;
    }
    if (coachVisible) {
      dismissCoach();
      render();
      return;
    }
    if (batchPost) {
      if (batchDirty && !confirm("Discard your unsaved destination edits?"))
        return;
      finishBatchDialog();
      maybeOpenPendingGuide();
      render();
      return;
    }
    if (prepare) {
      if (
        !confirm(
          "Close this task editor? Unsaved task changes will be discarded.",
        )
      )
        return;
      prepare = null;
      taskSourcePost = null;
      maybeOpenPendingGuide();
      render();
      return;
    }
    if (view !== "today") {
      // Walk the real hash history when there is in-app history behind
      // this view; a deep link with no prior in-app step goes home
      // instead of leaving the app.
      const api = historyApi();
      if (navSteps > 0 && api) {
        try {
          api.back();
        } catch {
          navigate("today");
        }
      } else {
        navigate("today");
      }
      return;
    }
    return;
  }
  // Real install prompt, from the beforeinstallprompt event held in
  // Settings. The prompt must fire inside this click (user activation);
  // without a held event there is nothing real to trigger.
  if (action === "install-app") {
    const promptEvent = installPromptEvent;
    if (!promptEvent) {
      toast("Install from your browser menu — GhostPost is ready when you are.");
      return;
    }
    installPromptEvent = null;
    void (async () => {
      try {
        await promptEvent.prompt();
        const choice = await promptEvent.userChoice;
        toast(
          choice.outcome === "accepted"
            ? "GhostPost is installing — find it on your home screen."
            : "Install dismissed. You can install anytime from Settings.",
        );
      } catch {
        toast("Install could not start. Try your browser menu instead.");
      }
      render();
    })();
    return;
  }
  if (action === "profile-menu") {
    profileMenuOpen = !profileMenuOpen;
    render();
    return;
  }
  if (action === "profile-settings") {
    profileMenuOpen = false;
    navigate("settings");
    return;
  }
  if (action === "update-info") {
    profileMenuOpen = false;
    navigate("settings");
    document
      .getElementById("profile-panel")
      ?.scrollIntoView?.({ behavior: "auto", block: "center" });
    return;
  }
  if (action === "workshop-idea") {
    const idea = workshopIdeas.find((x) => x.label === id);
    if (!idea) return;
    workshopEditor = {
      ...workshopEditor,
      text: workshopEditor.text?.trim()
        ? workshopEditor.text + "\n" + idea.starter
        : idea.starter,
    };
    workshopDirty = true;
    render();
    document
      .querySelector<HTMLElement>("#workshop-form textarea")
      ?.focus();
    return;
  }
  if (action === "workshop-clear") {
    if (
      workshopDirty &&
      !confirm("Clear the workshop scratchpad? Unsaved text will be lost.")
    )
      return;
    workshopEditor = { id: "", title: "", text: "", platform: "general" };
    workshopDirty = false;
    render();
    return;
  }
  if (action === "workshop-save-draft") {
    void run(async () => {
      workshopEditor = await save("drafts", {
        ...workshopEditor,
        plannedAt: workshopEditor.plannedAt
          ? new Date(workshopEditor.plannedAt).toISOString()
          : "",
      });
      workshopEditor = { id: "", title: "", text: "", platform: "general" };
      workshopDirty = false;
      toast("Workshop draft saved.");
    });
    return;
  }
  if (action === "workshop-schedule") {
    if (!workshopEditor.plannedAt) {
      toast("Pick a reminder date in the Workshop first.");
      document
        .querySelector<HTMLElement>('#workshop-form input[name="plannedAt"]')
        ?.focus();
      return;
    }
    void run(async () => {
      await save("drafts", {
        ...workshopEditor,
        plannedAt: new Date(workshopEditor.plannedAt!).toISOString(),
      });
      workshopEditor = { id: "", title: "", text: "", platform: "general" };
      workshopDirty = false;
      toast(
        "Scheduled as a reminder — GhostPost does not publish for you. It is listed under Scheduled reminders.",
      );
    });
    return;
  }
  if (action === "workshop-post-now") {
    if (!workshopEditor.text?.trim()) {
      toast("Write something in the Workshop first.");
      return;
    }
    openPrepare(
      { id: "", text: workshopEditor.text },
      "workshop:" + crypto.randomUUID(),
    );
    return;
  }
  if (action === "buffer-draft" && post) {
    if (!(post.text || "").trim()) {
      toast("This post has no caption text to save as a draft.");
      return;
    }
    void run(async () => {
      await save("drafts", {
        id: "",
        title: draftTitleFor(post),
        text: post.text || "",
        platform: "general",
        campaign: "",
        plannedAt: "",
        sourcePostId: post.id,
        sourceChannelId: post.channelId,
        sourceAssetKeys: [
          ...(mediaSelected.get(post.id) ||
            new Set(post.assets?.map((a) => a.key))),
        ],
        contentRef: "buffer:" + post.id,
      });
      toast("Saved to drafts. Source media stays linked.");
    });
    return;
  }
  if (action === "buffer-schedule" && post) {
    const input = document.querySelector<HTMLInputElement>(
      `[data-schedule-at="${CSS.escape(post.id)}"]`,
    );
    const at = bufferScheduleAt.get(post.id) || input?.value || "";
    if (!at) {
      toast("Pick a reminder date on the card first.");
      input?.focus();
      return;
    }
    void run(async () => {
      await save("drafts", {
        id: "",
        title: draftTitleFor(post),
        text: post.text || "",
        platform: "general",
        campaign: "",
        plannedAt: new Date(at).toISOString(),
        sourcePostId: post.id,
        sourceChannelId: post.channelId,
        sourceAssetKeys: [
          ...(mediaSelected.get(post.id) ||
            new Set(post.assets?.map((a) => a.key))),
        ],
        contentRef: "buffer:" + post.id,
      });
      toast(
        "Scheduled as a reminder — GhostPost does not publish for you. It is listed under Scheduled reminders.",
      );
    });
    return;
  }
  if (action === "buffer-post-now" && post) {
    startBatch(post);
    return;
  }
  if (action === "coach-dismiss") {
    dismissCoach();
    render();
    return;
  }
  if (action === "guide-hint-dismiss") {
    dismissGuideHint();
    render();
    return;
  }
  if (action === "coach-next") {
    if (guidePage < guidePages.length - 1) guidePage += 1;
    render();
    document.querySelector<HTMLElement>(".coach-card")?.focus();
    return;
  }
  if (action === "coach-back") {
    if (guidePage > 0) guidePage -= 1;
    render();
    document.querySelector<HTMLElement>(".coach-card")?.focus();
    return;
  }
  if (action === "coach-page") {
    const n = Number(id);
    if (Number.isInteger(n) && n >= 0 && n < guidePages.length)
      guidePage = n;
    render();
    document.querySelector<HTMLElement>(".coach-card")?.focus();
    return;
  }
  if (action === "coach-open") {
    if (prepare || batchPost) {
      coachPending = true;
      toast("The guide will open when the task editor closes.");
      return;
    }
    showCoach(true);
    render();
    return;
  }
  if (action === "next-buffer") {
    const next = nextCampaignPost();
    if (next) startBatch(next);
    else toast("Refresh your Buffer queue first.");
    return;
  }
  if (
    action === "campaign-select" ||
    action === "campaign-next" ||
    action === "campaign-prev"
  ) {
    const group = visibleGroups().find(
      (g) => g.length > 1 && groupKey(g) === id,
    );
    if (!group || !id) return;
    if (action === "campaign-select") {
      const version = target.dataset.version;
      if (group.some((p) => p.id === version))
        selectedCampaignVersion.set(id, version!);
    } else {
      const current = group.findIndex(
        (p) => p.id === selectedCampaignVersion.get(id),
      );
      const position = current < 0 ? 0 : current;
      selectedCampaignVersion.set(
        id,
        group[
          (position + (action === "campaign-next" ? 1 : -1) + group.length) %
            group.length
        ].id,
      );
    }
    render();
    document
      .querySelector<HTMLElement>(
        `[data-action="campaign-select"][data-id="${CSS.escape(id)}"][data-version="${CSS.escape(selectedCampaignVersion.get(id) || group[0].id)}"]`,
      )
      ?.focus();
    return;
  }
  if (
    action === "download-asset" ||
    action === "download-selected" ||
    action === "download-campaign"
  ) {
    void run(async () => {
      const sources =
        action === "download-campaign"
          ? visibleGroups().find((g) => groupKey(g) === id) || []
          : post
            ? [post]
            : batchPost?.id === id
              ? [batchPost]
              : taskSourcePost?.id === id
                ? [taskSourcePost]
                : [];
      const items = sources
        .filter((source): source is Post => Boolean(source))
        .flatMap((source) =>
          (source.assets || [])
            .filter((asset) =>
              action === "download-asset"
                ? asset.key === target.dataset.key
                : action === "download-campaign" ||
                  (
                    mediaSelected.get(source.id) ||
                    new Set(source.assets?.map((a) => a.key))
                  ).has(asset.key),
            )
            .map((asset) => ({ post: source, asset })),
        );
      await downloadAssets(items, action !== "download-asset");
      toast("Download prepared. Attach the files yourself before publishing.");
    });
    return;
  }
  if (action === "refresh-source") {
    void run(async () => {
      if (!id) return;
      const updated = (await api.post("/api/buffer/post", { postId: id })).data
        .post as Post;
      queue = queue.map((p) => (p.id === id ? updated : p));
      history = history.map((p) => (p.id === id ? updated : p));
      if (batchPost?.id === id) batchPost = updated;
      if (taskSourcePost?.id === id) taskSourcePost = updated;
      mediaSelected.delete(id);
      toast("Source media refreshed. Your edited caption is preserved.");
    });
    return;
  }
  if (action === "batch-post" && post) {
    startBatch(post);
    return;
  }
  if (action === "batch-close") {
    if (batchDirty && !confirm("Discard your unsaved destination edits?"))
      return;
    finishBatchDialog();
    maybeOpenPendingGuide();
    render();
    return;
  }
  if (action === "batch-settings") {
    bulkPrepareRemaining = [];
    bulkPrepareTotal = 0;
    bulkPrepareDone = 0;
    batchPost = null;
    navigate("settings");
    maybeOpenPendingGuide();
    render();
    return;
  }
  if (action === "batch-copy") {
    const text = batchText[id || ""];
    void copyQuiet(text).then((ok) => {
      if (!ok) {
        toast("Clipboard unavailable. Select the caption and copy it manually.");
        return;
      }
      if (id) copiedDestinations.add(id);
      toast("Caption copied. Publish manually at your destination.");
      render();
    });
    return;
  }
  if (action === "batch-copy-all") {
    const dest = active(ws.destinations).filter(
      (d) =>
        batchSelected.includes(d.id) && d.active !== false && url(d.url),
    );
    if (!dest.length) {
      toast("Select at least one destination.");
      return;
    }
    const joined = dest
      .map((d) => `--- ${d.name} ---\n${batchText[d.id] || ""}`)
      .join("\n\n");
    void copyQuiet(joined).then((ok) => {
      if (!ok) {
        toast(
          "Clipboard unavailable. Select the captions and copy them manually.",
        );
        return;
      }
      for (const d of dest) copiedDestinations.add(d.id);
      toast(`Copied ${dest.length} caption${dest.length === 1 ? "" : "s"}.`);
      render();
    });
    return;
  }
  if (action === "batch-share") {
    const d = ws.destinations.find((x) => x.id === id);
    if (!d) return;
    if (navigator.share) {
      void navigator.share({ text: batchText[d.id] || "" }).catch((err) => {
        if (err?.name !== "AbortError")
          toast("System Share unavailable. Use Copy caption.");
      });
    } else
      toast("System Share isn't available in this browser. Use Copy caption.");
    return;
  }
  if (action === "batch-open" || action === "batch-open-all") {
    const dest = active(ws.destinations).filter(
      (d) =>
        d.active !== false &&
        url(d.url) &&
        (action === "batch-open-all"
          ? batchSelected.includes(d.id)
          : d.id === id),
    );
    if (!dest.length) {
      toast("Select an active destination.");
      return;
    }
    // Copy FIRST, synchronously, inside this click handler — clipboard
    // writes need transient user activation and opening the tab spends it.
    // copyQuiet is only *called* here (never awaited in the loop), so every
    // writeText is invoked while the gesture is still live. With several
    // destinations the clipboard ends up holding the last one's caption;
    // the toast says so, and Copy all has every caption.
    const mediaUrl = firstImageMediaUrl(batchPost);
    blockedDestinations = [];
    let copiedName = "";
    for (const d of dest) {
      const text = batchText[d.id] || "";
      if (text.trim()) {
        void copyQuiet(text).then((ok) => {
          if (!ok)
            toast(
              "Clipboard unavailable. Select the caption and copy it manually.",
            );
        });
        copiedName = d.name || d.platform || "Destination";
      }
      const launch = shareLaunch(d, text, mediaUrl);
      // window.open() returns null when the browser blocks the tab (only
      // ~1 popup per gesture is allowed). Collect the blocked ones instead
      // of failing silently.
      if (!window.open(launch.url, "_blank", "noopener,noreferrer"))
        blockedDestinations.push({
          id: d.id,
          name: d.name || d.platform || "Destination",
          url: launch.url,
        });
    }
    if (blockedDestinations.length) {
      render();
      toast(
        blockedDestinations.length === 1
          ? "1 tab was blocked — allow pop-ups for ghostpost.planet-x.co, or open it from the link below."
          : `${blockedDestinations.length} tabs were blocked — allow pop-ups for ghostpost.planet-x.co, or open them one by one.`,
      );
    } else if (action === "batch-open") {
      toast("Caption copied — paste it in the composer.");
    } else if (copiedName) {
      toast(
        `Opened ${dest.length} destination page${dest.length === 1 ? "" : "s"}. The ${copiedName} caption is on the clipboard — Copy all has every caption.`,
      );
    } else {
      toast(
        `Opened ${dest.length} destination page${dest.length === 1 ? "" : "s"}. Add a caption to copy it first next time.`,
      );
    }
    return;
  }
  if (action === "batch-save") {
    const source = batchPost;
    if (!source) return;
    const dest = active(ws.destinations).filter(
      (d) => batchSelected.includes(d.id) && d.active !== false && url(d.url),
    );
    if (!dest.length) {
      toast("Select at least one destination.");
      return;
    }
    if (
      !confirm(
        "Save " +
          dest.length +
          " manual posting tasks? Nothing will be published automatically.",
      )
    )
      return;
    void run(async () => {
      if (dest.some((d) => !batchText[d.id]?.trim()))
        throw new Error(
          "Every selected destination needs a caption. Review the empty version before saving.",
        );
      for (const d of dest)
        await save("tasks", {
          id:
            ws.tasks.find(
              (t) =>
                t.contentRef === "buffer:" + source.id &&
                t.destinationId === d.id &&
                t.state !== "complete" &&
                !t.archived,
            )?.id || "",
          sourcePostId: source.id,
          sourceChannelId: source.channelId,
          sourceAssetKeys: [
            ...(mediaSelected.get(source.id) ||
              new Set(source.assets?.map((a) => a.key))),
          ],
          text: batchText[d.id],
          contentRef: "buffer:" + source.id,
          destinationId: d.id,
          destinationName: d.name,
          destinationUrl: d.url,
          state: "pending",
          notes: "Prepared from Buffer. Publish manually.",
        });
      batchPost = null;
      batchDirty = false;
      if (bulkPrepareTotal > 0) {
        bulkPrepareDone += 1;
        const more = bulkPrepareRemaining.length > 0;
        advanceBulkPrepare();
        if (more)
          toast(
            "Saved " + dest.length + " manual tasks. Nothing was published.",
          );
      } else {
        toast("Saved " + dest.length + " manual tasks. Nothing was published.");
      }
    });
    return;
  }
  if (action === "dismiss") {
    message = "";
    render();
    return;
  }
  if (action === "reload-app") {
    location.reload();
    return;
  }
  if (action === "today" || action === "settings") {
    navigate(action === "today" ? "today" : "settings");
    return;
  }
  if (action === "queue" || action === "drafts" || action === "schedule") {
    navigate(
      action === "queue"
        ? "queue"
        : action === "drafts"
          ? "composer"
          : "schedule",
    );
    return;
  }
  if (action === "copy-callback") {
    void copy("https://ghostpost.planet-x.co/api/auth/buffer/callback");
    return;
  }
  if (action === "connect" && !configured) {
    navigate("settings");
    toast("Finish the Buffer setup shown here first.");
    return;
  }
  if (action === "new") {
    event.preventDefault();
    if (dirty && !confirm("Discard unsaved draft changes?")) return;
    editor = { id: "", title: "", text: "", platform: "general" };
    dirty = false;
    navigate("composer");
    return;
  }
  if (action === "schedule-prev-month" || action === "schedule-next-month") {
    shiftScheduleMonth(action === "schedule-prev-month" ? -1 : 1);
    render();
    return;
  }
  if (action === "day") {
    selectedDay = id || "";
    render();
    return;
  }
  if (action === "clear-day") {
    selectedDay = "";
    render();
    return;
  }
  if (action === "edit-draft") {
    if (dirty && !confirm("Discard unsaved draft changes?")) return;
    const found = ws.drafts.find((d) => d.id === id);
    if (!found) {
      toast("That record is no longer available. Reload your workspace.");
      return;
    }
    editor = { ...found };
    dirty = false;
    navigate("composer");
    return;
  }
  if (action === "edit-destination") {
    const found = ws.destinations.find((d) => d.id === id);
    if (!found) {
      toast("That record is no longer available. Reload your workspace.");
      return;
    }
    destinationEditor = { ...found };
    render();
    document
      .getElementById("destination-form")
      ?.scrollIntoView({ behavior: "auto", block: "center" });
    return;
  }
  if (action === "new-destination") {
    destinationEditor = { id: "", name: "", platform: "Reddit", active: true };
    render();
    return;
  }
  if (action === "prepare-post" && post) {
    taskSourcePost = post;
    openPrepare(
      {
        id: "",
        text: post.text,
        sourcePostId: post.id,
        sourceChannelId: post.channelId,
        sourceAssetKeys: [
          ...(mediaSelected.get(post.id) ||
            new Set(post.assets?.map((a) => a.key))),
        ],
      },
      "buffer:" + post.id,
    );
    return;
  }
  if (action === "prepare-draft") {
    const found = ws.drafts.find((d) => d.id === id);
    if (!found) {
      toast("That record is no longer available. Reload your workspace.");
      return;
    }
    openPrepare(found, "draft:" + id);
    if (found.sourcePostId) {
      taskSourcePost = null;
      void run(async () => {
        taskSourcePost = (
          await api.post("/api/buffer/post", {
            postId: found.sourcePostId,
          })
        ).data.post;
        if (taskSourcePost && found.sourceAssetKeys)
          mediaSelected.set(
            taskSourcePost.id,
            new Set(found.sourceAssetKeys),
          );
      });
    }
    return;
  }
  if (action === "open-task") {
    const found = ws.tasks.find((t) => t.id === id);
    if (!found) {
      toast("That record is no longer available. Reload your workspace.");
      return;
    }
    prepare = { ...found };
    prepareDestinationIds = new Set(found.destinationId ? [found.destinationId] : []);
    taskSourcePost = null;
    render();
    if (prepare.sourcePostId)
      void run(async () => {
        taskSourcePost = (
          await api.post("/api/buffer/post", { postId: prepare!.sourcePostId })
        ).data.post;
        if (taskSourcePost && prepare?.sourceAssetKeys)
          mediaSelected.set(
            taskSourcePost.id,
            new Set(prepare.sourceAssetKeys),
          );
      });
    return;
  }
  if (action === "close-prepare") {
    if (
      confirm("Close this task editor? Unsaved task changes will be discarded.")
    ) {
      prepare = null;
      taskSourcePost = null;
      maybeOpenPendingGuide();
      render();
    }
    return;
  }
  if (action === "destinations") {
    prepare = null;
    navigate("settings");
    maybeOpenPendingGuide();
    render();
    return;
  }
  if (action === "copy-post") {
    void copy(post?.text);
    return;
  }
  if (action === "copy-editor") {
    void copy(editor.text);
    return;
  }
  if (action === "copy-task") {
    void copy(prepare?.text);
    return;
  }
  if (action === "prepare-open" && prepare) {
    const selected = active(ws.destinations).filter((d) =>
      prepareDestinationIds.has(d.id),
    );
    const targets =
      selected.length > 0
        ? selected
        : prepare.destinationUrl
          ? [{ url: prepare.destinationUrl, name: "Destination" }]
          : [];
    if (!targets.length) {
      toast("Select at least one destination.");
      return;
    }
    const mediaUrl = firstImageMediaUrl(taskSourcePost);
    let blocked = 0;
    for (const d of targets) {
      // Copy first, synchronously, before the tab takes focus — same
      // clipboard-activation rule as the batch dialog.
      if ((prepare.text || "").trim())
        void copyQuiet(prepare.text || "").then((ok) => {
          if (!ok)
            toast(
              "Clipboard unavailable. Select the caption and copy it manually.",
            );
        });
      const launch = launchFor(
        { url: d.url },
        prepare.text || "",
        mediaUrl,
      );
      if (!launch) {
        blocked += 1;
        continue;
      }
      if (!window.open(launch.url, "_blank", "noopener,noreferrer"))
        blocked += 1;
    }
    if (blocked)
      toast(
        `${blocked} tab${blocked === 1 ? "" : "s"} blocked — allow pop-ups for ghostpost.planet-x.co, or open the destination from Settings.`,
      );
    else if (targets.length === 1)
      toast("Caption copied — paste it in the composer.");
    else
      toast(
        `Opened ${targets.length} destinations. The caption is on the clipboard — paste it in each composer.`,
      );
    return;
  }
  if (action === "bulk-select-all") {
    for (const p of filtered(queue)) queueSelected.add(p.id);
    render();
    return;
  }
  if (action === "bulk-clear") {
    queueSelected.clear();
    render();
    return;
  }
  if (action === "bulk-copy") {
    const posts = selectedQueuePosts();
    if (!posts.length) {
      toast("Select at least one post.");
      return;
    }
    void copy(
      posts
        .map(
          (p) =>
            `--- ${channels.find((c) => c.id === p.channelId)?.name || "Buffer"} · ${date(p.sentAt || p.dueAt || p.createdAt)} ---\n${p.text || "Media-only post"}`,
        )
        .join("\n\n"),
    );
    return;
  }
  if (action === "bulk-drafts") {
    const posts = selectedQueuePosts();
    const withText = posts.filter((p) => (p.text || "").trim());
    const skipped = posts.length - withText.length;
    if (!posts.length) {
      toast("Select at least one post.");
      return;
    }
    if (!withText.length) {
      toast("Selected posts have no caption text to save as drafts.");
      return;
    }
    void run(async () => {
      if (ws.drafts.length + withText.length > 100)
        throw new Error(
          `Adding ${withText.length} drafts would exceed the 100-draft limit (${ws.drafts.length} saved). Archive old drafts first.`,
        );
      for (const post of withText)
        await save("drafts", {
          id: "",
          title: draftTitleFor(post),
          text: post.text || "",
          platform: "general",
          campaign: "",
          plannedAt: "",
          sourcePostId: post.id,
          sourceChannelId: post.channelId,
          sourceAssetKeys: [
            ...(mediaSelected.get(post.id) ||
              new Set(post.assets?.map((a) => a.key))),
          ],
          contentRef: "buffer:" + post.id,
        });
      queueSelected.clear();
      toast(
        `Added ${withText.length} draft${withText.length === 1 ? "" : "s"} from Buffer posts. Source media stays linked.` +
          (skipped
            ? ` Skipped ${skipped} media-only post${skipped === 1 ? "" : "s"} with no caption.`
            : ""),
      );
    });
    return;
  }
  if (action === "bulk-prepare") {
    const posts = selectedQueuePosts();
    if (!posts.length) {
      toast("Select at least one post.");
      return;
    }
    bulkPrepareRemaining = [...posts];
    bulkPrepareTotal = posts.length;
    bulkPrepareDone = 0;
    queueSelected.clear();
    advanceBulkPrepare();
    return;
  }
  if (action === "bulk-download") {
    const posts = selectedQueuePosts();
    if (!posts.length) {
      toast("Select at least one post.");
      return;
    }
    void run(async () => {
      const items = posts.flatMap((post) =>
        (post.assets || [])
          .filter((asset) =>
            (
              mediaSelected.get(post.id) ||
              new Set(post.assets?.map((a) => a.key))
            ).has(asset.key),
          )
          .map((asset) => ({ post, asset })),
      );
      await downloadAssets(items, items.length > 1);
      toast("Download prepared. Attach the files yourself before publishing.");
    });
    return;
  }
  if (action === "bulk-tasks") {
    const all = selectedQueuePosts();
    const posts = all.filter((p) => (p.text || "").trim());
    const skipped = all.length - posts.length;
    if (!posts.length) {
      toast("Select at least one post with caption text.");
      return;
    }
    const dest = active(ws.destinations).filter(
      (d) => d.active !== false && url(d.url),
    );
    if (!dest.length) {
      toast("Add an active destination in Settings first.");
      return;
    }
    const total = posts.length * dest.length;
    if (ws.tasks.length + total > 100) {
      toast(
        `That would save ${total} manual tasks but only ${100 - ws.tasks.length} task slots remain. Select fewer posts first.`,
      );
      return;
    }
    const currentBytes = new TextEncoder().encode(JSON.stringify(ws)).length;
    const estimate = posts.reduce(
      (sum, p) => sum + dest.length * ((p.text || "").length + 400),
      0,
    );
    if (currentBytes + estimate > 220000) {
      toast(
        "That would exceed the 220 KB workspace limit. Select fewer posts first.",
      );
      return;
    }
    if (
      !confirm(
        `Save ${total} manual tasks (${posts.length} posts × ${dest.length} destinations)? Nothing will be published automatically.`,
      )
    )
      return;
    void run(async () => {
      for (const post of posts) {
        for (const d of dest) {
          await save("tasks", {
            id:
              ws.tasks.find(
                (t) =>
                  t.contentRef === "buffer:" + post.id &&
                  t.destinationId === d.id &&
                  t.state !== "complete" &&
                  !t.archived,
              )?.id || "",
            sourcePostId: post.id,
            sourceChannelId: post.channelId,
            sourceAssetKeys: [
              ...(mediaSelected.get(post.id) ||
                new Set(post.assets?.map((a) => a.key))),
            ],
            text: variantFor(post.text, d),
            contentRef: "buffer:" + post.id,
            destinationId: d.id,
            destinationName: d.name,
            destinationUrl: d.url,
            state: "pending",
            notes: "Prepared from Buffer. Publish manually.",
          });
        }
      }
      queueSelected.clear();
      toast(
        `Saved ${total} manual tasks. Nothing was published.` +
          (skipped
            ? ` Skipped ${skipped} media-only post${skipped === 1 ? "" : "s"} with no caption.`
            : ""),
      );
    });
    return;
  }
  void run(async () => {
    if (action !== "signin" && user) await verifyAccount();
    if (action === "signin") {
      await auth.signInWithRedirect();
      return;
    }
    if (action === "check-setup") {
      const status = (await api.get("/api/buffer/status")).data;
      configured = status.configured;
      statusError =
        status.databaseReady === false
          ? "GhostPost could not reach its database."
          : "";
      toast(
        configured
          ? "Buffer is ready. You can connect now."
          : "Buffer credentials are still missing from this deployment.",
      );
      return;
    }
    if (action === "connect") {
      if (!user) {
        await auth.signInWithRedirect();
        return;
      }
      if (!configured) throw new Error("Buffer configuration is incomplete.");
      const result = (await api.post("/api/buffer/start", {})).data;
      const targetUrl = new URL(result.authorizationUrl);
      if (
        targetUrl.origin !== "https://auth.buffer.com" ||
        targetUrl.pathname !== "/auth"
      )
        throw new Error("Invalid authorization destination.");
      location.assign(targetUrl.href);
    }
    if (
      action === "disconnect" &&
      confirm(
        "Disconnect Buffer and remove its stored credentials? Your GhostPost drafts and manual records will remain.",
      )
    ) {
      await api.post("/api/buffer/disconnect", {});
      linked = false;
      batchPost = null;
      taskSourcePost = null;
      batchText = {};
      prepare = null;
      batchSelected = [];
      batchDirty = false;
      coachPending = false;
      queueSelected.clear();
      bulkPrepareRemaining = [];
      bulkPrepareTotal = 0;
      bulkPrepareDone = 0;
      mediaSelected.clear();
      selectedCampaignVersion.clear();
      reconnect = false;
      connectedAt = null;
      channels = [];
      queue = [];
      history = [];
      queueCursor = "";
      historyCursor = "";
      lastSync = null;
      accountId = "";
      organizations = [];
      organizationId = "";
      queueLoaded = false;
      historyLoaded = false;
      clearBufferCache();
      search = "";
      statusFilter = "";
      channelFilter = "";
      selectedDay = "";
      selectedCampaignVersion.clear();
      mediaSelected.clear();
      toast("Buffer disconnected. Stored credentials removed.");
    }
    if (action === "signout") {
      if (dirty && !confirm("Sign out and discard unsaved draft changes?"))
        return;
      await auth.signOut();
      user = null;
      batchPost = null;
      taskSourcePost = null;
      batchText = {};
      prepare = null;
      prepareDestinationIds = new Set();
      profileMenuOpen = false;
      workshopEditor = { id: "", title: "", text: "", platform: "general" };
      workshopDirty = false;
      batchSelected = [];
      batchDirty = false;
      coachPending = false;
      queueSelected.clear();
      bulkPrepareRemaining = [];
      bulkPrepareTotal = 0;
      bulkPrepareDone = 0;
      mediaSelected.clear();
      selectedCampaignVersion.clear();
      ws = emptyWorkspace();
      channels = [];
      queue = [];
      history = [];
      editor = { id: "", text: "", title: "", platform: "general" };
      destinationEditor = { id: "", platform: "Reddit", active: true };
      prepare = null;
      dirty = false;
      linked = false;
      lastSync = null;
      accountId = "";
      organizationId = "";
      organizations = [];
      connectedAt = null;
      syncError = "";
      message = "";
      search = "";
      statusFilter = "";
      channelFilter = "";
      selectedDay = "";
      queueCursor = "";
      historyCursor = "";
      navigate("today");
    }
    if (action === "sync") await refreshBuffer();
    if (action === "sync-queue" || action === "more-queue")
      await sync("queue", action === "more-queue");
    if (action === "sync-history" || action === "more-history")
      await sync("history", action === "more-history");
    if (action === "duplicate") {
      const original = ws.drafts.find((d) => d.id === id);
      if (!original)
        throw new Error(
          "This record is no longer available. Reload your workspace.",
        );
      await save("drafts", {
        ...original,
        id: "",
        title: (original.title || "Draft").slice(0, 110) + " (copy)",
      });
      toast("Draft duplicated.");
    }
    if (
      action === "archive" &&
      confirm("Move this record to the recoverable archive?")
    ) {
      const record = ws[kind].find((item) => item.id === id);
      if (!record)
        throw new Error(
          "This record is no longer available. Reload your workspace.",
        );
      await save(kind, { ...record, archived: true });
      toast("Archived. Restore it in Settings.");
    }
    if (action === "restore") {
      const record = ws[kind].find((item) => item.id === id);
      if (!record)
        throw new Error(
          "This record is no longer available. Reload your workspace.",
        );
      await save(kind, {
        ...record,
        archived: false,
      });
      toast("Record restored.");
    }
    if (action === "complete-task" && prepare) {
      if (prepare.state !== "complete" && !confirmed)
        throw new Error(
          "Confirm you published the content yourself before recording completion.",
        );
      const destination = ws.destinations.find(
        (item) => item.id === prepare!.destinationId,
      );
      if (!destination)
        throw new Error(
          "Select an available destination before recording completion.",
        );
      prepare = await save("tasks", {
        ...prepare,
        destinationName: destination.name,
        destinationUrl: destination.url,
        state: prepare.state === "complete" ? "pending" : "complete",
      });
      toast(
        prepare.state === "complete"
          ? "Recorded as user-reported completion."
          : "Task reopened.",
      );
    }
    if (action === "reload-workspace") {
      await loadWorkspace();
      toast("Workspace reloaded. Unsaved editor text is preserved.");
    }
    if (action === "import") {
      if (
        dirty &&
        !confirm(
          "Import will refresh your workspace. Unsaved editor text will remain. Continue?",
        )
      )
        return;
      const file = await new Promise<File | null>((resolve) => {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.accept = ".json,application/json";
        picker.onchange = () => resolve(picker.files?.[0] || null);
        picker.addEventListener("cancel", () => resolve(null), { once: true });
        picker.click();
      });
      if (!file) return;
      if (file.size > 240000)
        throw new Error("Choose a workspace export smaller than 240 KB.");
      let exported: {
        application?: unknown;
        workspace?: Record<string, unknown>;
      };
      try {
        exported = JSON.parse(await file.text());
      } catch {
        throw new Error("That file isn't valid GhostPost JSON.");
      }
      if (exported.application !== "GhostPost" || !exported.workspace)
        throw new Error("Choose a GhostPost workspace export.");
      const source = exported.workspace;
      const counts = ["drafts", "destinations", "tasks"]
        .map((kind) => {
          if (!Array.isArray(source[kind]))
            throw new Error("Invalid workspace export.");
          return source[kind].length + " " + kind;
        })
        .join(", ");
      if (
        !confirm(
          "Import " +
            counts +
            " into this account? Existing records are preserved. Overlapping records will stop the import.",
        )
      )
        return;
      const result = (
        await api.post("/api/workspace/import", {
          revision: ws.revision,
          workspace: source,
        })
      ).data;
      ws = result.workspace;
      toast("Workspace imported. Buffer credentials were not included.");
    }
    if (action === "export") {
      const blob = new Blob(
        [
          JSON.stringify(
            {
              application: "GhostPost",
              version: "0.4.0",
              exportedAt: new Date().toISOString(),
              workspace: ws,
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      );
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = "GhostPost-11.14-v0.4.0-workspace.json";
      a.click();
      URL.revokeObjectURL(href);
      toast("Workspace export created without credentials.");
    }
  });
});
window.addEventListener("hashchange", () => {
  // An empty hash is home: the boot path defaults a hash-less URL to
  // "today", and the system/in-app back button lands the user on exactly
  // that URL (the entry before the first in-app view has no hash). Without
  // this the view stayed on the previous page with a stale back button
  // after backing out of the first view — found by the PWA merge probe.
  const next = (location.hash.slice(1) || "today") as View;
  if (
    ["today", "queue", "composer", "history", "settings", "workshop", "buffer", "schedule"].includes(next)
  ) {
    if (view !== next) {
      search = "";
      statusFilter = "";
      navSteps += 1;
    }
    view = next;
    // A view step pushes a new history entry above any open layer's entry,
    // so the layer no longer owns the current entry.
    if (layerStack.length) layerEntryCurrent = false;
  }
  render();
});
// System back button: close the top layer first (its history entry is
// already gone — this press consumed it), then let the hash handler walk
// the views. At home with nothing open the press exits, as usual.
window.addEventListener("popstate", (event) => {
  if (programmaticBacks > 0) {
    // A back-step our own programmatic close queued: the layer is already
    // closed in state, so there is nothing to do — just swallow this one
    // popstate. The entry we landed on becomes current, so re-derive
    // whether the top layer (if one opened since) still owns it.
    programmaticBacks -= 1;
    const top = layerStack[layerStack.length - 1];
    const landed = (event as PopStateEvent).state as
      | { gpLayer?: string }
      | null;
    layerEntryCurrent = !!top && landed?.gpLayer === top;
    return;
  }
  const top = layerStack[layerStack.length - 1];
  if (!top) return;
  const landed = (event as PopStateEvent).state as
    | { gpLayer?: string }
    | null;
  if (landed?.gpLayer !== top && !layerEntryCurrent) {
    // The layer's entry is buried under newer view entries — this back
    // press was a plain view step, not a layer dismissal.
    return;
  }
  layerStack.pop();
  layerEntryCurrent = false;
  if (!closeLayerState(top)) {
    // The user cancelled the discard confirm: put the layer back and
    // restore its history entry so back still closes it next time.
    layerStack.push(top);
    const api = historyApi();
    try {
      api?.pushState({ gpLayer: top }, "");
      layerEntryCurrent = true;
    } catch {
      /* The layer is open; its entry is best-effort. */
    }
  }
  render();
});
// PWA install prompt: hold the event so Settings can show a real Install
// button. preventDefault() stops the browser's own mini-infobar — the app
// offers install on the user's terms instead.
window.addEventListener("beforeinstallprompt", (event: Event) => {
  event.preventDefault();
  installPromptEvent = event as BeforeInstallPromptEvent;
  render();
});
window.addEventListener("appinstalled", () => {
  installPromptEvent = null;
  toast("GhostPost is installed — find it on your home screen.");
  render();
});
window.addEventListener("beforeunload", (event) => {
  if (dirty || batchDirty || prepare) {
    event.preventDefault();
    event.returnValue = "";
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !booting) void verifyAccount().catch(() => undefined);
});
window.addEventListener("online", render);
window.addEventListener("offline", render);
document.addEventListener("click", (event) => {
  if (!profileMenuOpen) return;
  const target = event.target as Element;
  if (target.closest(".profile-menu-wrap")) return;
  profileMenuOpen = false;
  render();
});
document.addEventListener("keydown", (event) => {
  if (profileMenuOpen && event.key === "Escape") {
    event.preventDefault();
    profileMenuOpen = false;
    render();
    return;
  }
  const coachCard = (event.target as Element)?.closest?.(".coach-card");
  if (coachCard && coachVisible) {
    if (event.key === "Escape") {
      event.preventDefault();
      dismissCoach();
      render();
      return;
    }
    if (event.key === "ArrowRight" && guidePage < guidePages.length - 1) {
      event.preventDefault();
      guidePage += 1;
      render();
      document.querySelector<HTMLElement>(".coach-card")?.focus();
      return;
    }
    if (event.key === "ArrowLeft" && guidePage > 0) {
      event.preventDefault();
      guidePage -= 1;
      render();
      document.querySelector<HTMLElement>(".coach-card")?.focus();
      return;
    }
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    event.key === "s" &&
    view === "composer"
  ) {
    event.preventDefault();
    void run(saveDraft);
  }
});
// Service worker — production only, HTTPS (or localhost) only. The dev
// server's HMR and the worker's cache would fight, and an insecure origin
// cannot register one at all. Registration failure is silent: offline-first
// is optional, the app works without the worker.
let swReloadArmed = false;
function registerServiceWorker() {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
      return;
    if (process.env.NODE_ENV !== "production") return;
    if (
      location.protocol !== "https:" &&
      location.hostname !== "localhost" &&
      location.hostname !== "127.0.0.1"
    )
      return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    void navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((registration) => {
        // Reload once when an UPDATE takes control, so nobody sits on a
        // stale shell. First install (no prior controller) does not reload.
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          if (!hadController || swReloadArmed) return;
          swReloadArmed = true;
          location.reload();
        });
        void registration.update().catch(() => undefined);
      })
      .catch(() => {
        /* Offline-first is optional. */
      });
  } catch {
    /* Optional registration. */
  }
}
// New-deploy detection (round 8): a long-lived tab must not sit on a
// stale build forever. The build writes public/version.json with its commit
// SHA; the client stores the last-seen SHA and, when it changes, offers a
// reload instead of silently running old code. Round 7 changed no
// service-worker bytes, so no worker update fired and a tab open since
// before that deploy kept the old chunk — the owner saw the old
// "partly failed" banner at 23:31 after round 7 had shipped. The check is
// best-effort and silent: no network, no file, or no storage means no
// notice, never an error.
const BUILD_FINGERPRINT_KEY = "ghostpost-build-v1";
let updateAvailable = false;
async function checkForUpdate() {
  try {
    if (typeof fetch !== "function" || typeof localStorage === "undefined")
      return;
    const response = await fetch("/version.json", { cache: "no-store" });
    if (!response || !response.ok) return;
    const data = (await response.json()) as { build?: unknown };
    const build = typeof data?.build === "string" ? data.build : "";
    if (!build) return;
    const seen = localStorage.getItem(BUILD_FINGERPRINT_KEY);
    if (!seen) {
      localStorage.setItem(BUILD_FINGERPRINT_KEY, build);
      return;
    }
    if (seen !== build) {
      // Record the new build now, so the notice shows exactly once: after
      // the user reloads, the stored fingerprint already matches and the
      // banner does not come back on every load. (Round 8 probe catch:
      // without this the banner reappeared after every reload.)
      localStorage.setItem(BUILD_FINGERPRINT_KEY, build);
      updateAvailable = true;
      render();
    }
  } catch {
    /* Version check is optional. */
  }
}
async function init() {
  applyTheme();
  const query = new URLSearchParams(location.search);
  // Only the dedicated Buffer callback redirect sets this marker. Generic
  // code/state parameters are not interpreted as Buffer callbacks.
  const bufferCallback = query.get("gp_buffer") === "1";
  const callback = bufferCallback
    ? {
        state: query.get("gp_state"),
        code: query.get("gp_code"),
        error: query.get("gp_error"),
      }
    : null;
  if (bufferCallback) historyReplace();
  try {
    user = await auth.getUser();
  } catch (err) {
    message = errorMessage(err);
  }
  try {
    const status = (await api.get("/api/buffer/status")).data;
    configured = status.configured;
    statusError =
      status.databaseReady === false
        ? "GhostPost could not reach its database."
        : "";
  } catch (err) {
    statusError = errorMessage(err);
  }
  if (callback) {
    if (!user)
      message =
        "Your GhostPost session expired. Sign in, then start Connect Buffer again.";
    else if (!callback.state || (!callback.code && !callback.error))
      message =
        "Buffer authorization was incomplete. Start Connect Buffer again.";
    else {
      try {
        const result = (await api.post("/api/buffer/finish", callback)).data;
        message = result.message;
      } catch (err) {
        message = errorMessage(err);
      }
    }
  }
  if (user) {
    try {
      await loadWorkspace();
    } catch (err) {
      message = errorMessage(err);
    }
    try {
      await loadConnection();
    } catch (err) {
      syncError = errorMessage(err);
    }
    // Last good Buffer data renders first; the background refresh below
    // replaces it with fresh data when it succeeds. Without this, a
    // rate-limited boot left the app blank.
    if (linked) restoreBufferCache();
  }
  view = ["today", "queue", "composer", "history", "settings", "workshop", "buffer", "schedule"].includes(
    location.hash.slice(1),
  )
    ? (location.hash.slice(1) as View)
    : "today";
  booting = false;
  maybeShowGuideHint();
  render();
  startHeroWander();
  registerServiceWorker();
  void checkForUpdate();
  document.addEventListener("visibilitychange", () => {
    void checkForUpdate();
  });
  // Cross-tab: if another tab synced successfully within the last minute,
  // the shared cache (restored above) is already fresh — this tab's boot
  // sync would only re-spend the same Buffer budget for the same data.
  // The cache is the source of truth here, not a guess: it is only
  // written on a successful sync.
  if (
    user &&
    linked &&
    !reconnect &&
    !recentSharedSync(Date.now() - 60000)
  )
    await run(() => refreshBuffer({ skipLoadedChannels: true }));
}
function historyReplace() {
  window.history.replaceState(null, "", "/" + location.hash);
}
void init();
