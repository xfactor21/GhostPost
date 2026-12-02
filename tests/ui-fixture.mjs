// Synthetic API boundary for DOM tests; never used by application routes.
export const channels = ["linkedin", "facebook", "threads"].map(
  (service, i) => ({
    id: "channel-" + i,
    name: "Fixture " + service,
    service,
    isDisconnected: false,
    isLocked: false,
    isQueuePaused: false,
    timezone: "UTC",
  }),
);
export const posts = [0, 1, 2].flatMap((c) =>
  channels.map((channel, i) => ({
    id: `post-${c}-${i}`,
    channelId: channel.id,
    status: "sent",
    text: `Campaign ${c} ${channel.service} original caption`,
    sentAt: new Date(Date.UTC(2026, 10, 14, 12, c, 20 + i)).toISOString(),
    createdAt: "2026-11-13T00:00:00Z",
    assets: [0, 1].map((j) => {
      // One video post with no Buffer thumbnail: the case the owner
      // reported — its card must still show a real thumbnail (the video's
      // own first frame), not an empty tile.
      const noPosterVideo = c === 0 && i === 0 && j === 0;
      return {
        id: null,
        key: `asset${c}${i}${j}`,
        mimeType: noPosterVideo ? "video/mp4" : "image/png",
        source: noPosterVideo
          ? "https://example.invalid/clip.mp4"
          : "https://example.invalid/original.png",
        thumbnail: noPosterVideo ? "" : "https://example.invalid/thumb.png",
      };
    }),
  })),
);
export const state = {
  reverse: false,
  failSync: false,
  signedIn: true,
  calls: [],
  // The /version.json stub returns this build; "seen" matches the
  // localStorage stub (which returns "seen" for every key), so the boot
  // version check stays quiet unless a test changes it.
  versionBuild: "seen",
  workspace: {
    revision: 0,
    drafts: [
      { id: "draft", title: "Synthetic draft", text: "Draft without media" },
    ],
    tasks: [],
    destinations: [
      {
        id: "reddit",
        name: "Fixture Reddit",
        platform: "Reddit",
        url: "https://www.reddit.com/r/test/",
        active: true,
      },
      {
        id: "threads",
        name: "Fixture Threads",
        platform: "Threads",
        url: "https://www.threads.com/",
        active: true,
      },
    ],
  },
};
export const auth = {
  getUser: async () =>
    state.signedIn
      ? {
          userId: "dom-user",
          name: state.userName || "Synthetic User",
          email: "synthetic@example.test",
        }
      : null,
  signOut: async () => {
    state.signedIn = false;
  },
  updateName: async (name) => {
    state.userName = name;
  },
  signInWithRedirect: async () => {},
};
export const api = {
  async get(path) {
    state.calls.push({ path });
    if (path === "/api/buffer/status") return { data: { configured: true } };
    if (path === "/api/workspace")
      return { data: structuredClone(state.workspace) };
    if (path === "/api/buffer/me")
      return { data: { connected: true, reconnectRequired: false } };
    throw new Error("Unexpected fixture read " + path);
  },
  async post(path, body) {
    state.calls.push({ path, body: structuredClone(body) });
    if (path === "/api/buffer/start")
      return {
        data: {
          authorizationUrl:
            "https://auth.buffer.com/auth?client_id=synthetic&state=synthetic",
        },
      };
    if (path === "/api/buffer/sync") {
      // Round 7: failSync simulates Buffer's rate limit so the app must
      // keep showing its last good data instead of going blank.
      if (state.failSync)
        throw new Error(
          "Buffer rate limit reached. Wait at least a minute before refreshing.",
        );
      return {
        data: {
          accountId: "fixture-account",
          organizationId: "fixture-org",
          organizations: [{ id: "fixture-org", name: "Synthetic QA" }],
          channels,
          posts:
            body.mode === "history"
              ? state.reverse
                ? [...posts].reverse()
                : posts
              : posts,
          syncedAt: Date.now(),
          pageInfo: { hasNextPage: false },
        },
      };
    }
    if (path === "/api/buffer/post")
      return {
        data: {
          post: structuredClone(posts.find((p) => p.id === body.postId)),
        },
      };
    throw new Error("Unexpected fixture write " + path);
  },
  async put(path, body) {
    state.calls.push({ path, body: structuredClone(body) });
    const [, , , kind, id] = path.split("/");
    if (body.revision !== state.workspace.revision)
      throw new Error("Fixture revision mismatch");
    state.workspace = {
      ...state.workspace,
      revision: body.revision + 1,
      [kind]: [
        ...state.workspace[kind].filter((v) => v.id !== id),
        { ...body, id },
      ],
    };
    return { data: structuredClone(state.workspace) };
  },
};
