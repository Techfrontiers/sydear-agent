// Browser-safe sync and one-time migration between local browser cache
// (IndexedDB / localStorage) and SYDEAR Agent Core Server. No Node built-ins.

export async function hydrateLocalSessions(store, { owner, channel }, remoteSessions = []) {
  const remoteIds = new Set(remoteSessions.map(s => s.id));
  const existingSessions = (await store.list("sessions", owner))
    .filter(s => s.owner === owner && s.channel === channel);
  const existingTurns = (await store.list("turns", owner))
    .filter(t => t.owner === owner && t.channel === channel);

  await store.transaction(async tx => {
    // Remove local sessions not present on server.
    for (const s of existingSessions) {
      if (!remoteIds.has(s.id)) {
        await tx.delete("sessions", owner, s.id);
      }
    }
    // Clear existing turns for this channel so hydrated messages match server cleanly.
    for (const t of existingTurns) {
      await tx.delete("turns", owner, t.id);
    }
    for (const rs of remoteSessions) {
      const messages = Array.isArray(rs.messages) ? rs.messages : [];
      const userTurns = messages.filter(m => m && m.role === "user").length;
      const turnCount = messages.length ? Math.max(1, userTurns) : 0;
      await tx.put("sessions", owner, rs.id, {
        channel,
        title: String(rs.title || "แชทใหม่").slice(0, 120),
        createdAt: rs.createdAt || Date.now(),
        updatedAt: rs.updatedAt || rs.createdAt || Date.now(),
        turnCount,
      });
      if (messages.length) {
        await tx.put("turns", owner, rs.id + ":synced", {
          sessionId: rs.id,
          channel,
          seq: 0,
          status: "complete",
          messages: structuredClone(messages),
          updatedAt: rs.updatedAt || Date.now(),
        });
      }
    }
  });
}

export async function hydrateLocalMemories(store, { owner }, remoteMemories = []) {
  const remoteIds = new Set(remoteMemories.map(m => m.id));
  const existing = (await store.list("memories", owner))
    .filter(m => m.owner === owner && m.migrationState !== "pending");

  await store.transaction(async tx => {
    for (const row of existing) {
      if (!remoteIds.has(row.id)) {
        await tx.delete("memories", owner, row.id);
      }
    }
    for (const m of remoteMemories) {
      await tx.put("memories", owner, m.id, {
        text: m.text,
        scope: m.scope || "personal",
        source: m.source === "auto" ? "auto" : "manual",
        category: m.category || "",
        enabled: m.enabled !== false,
        createdAt: m.createdAt || Date.now(),
        updatedAt: m.updatedAt || m.createdAt || Date.now(),
      });
    }
  });
}

export async function syncSessionsFromCore({
  client, sessions, store, owner, channel, storage, activeKey, NEW_CHAT = "__new__",
}) {
  const remote = await client.listSessions();
  const remoteSessions = Array.isArray(remote?.sessions) ? remote.sessions : [];
  const localSessions = await sessions.list();

  // Automatic one-time migration: server has 0 sessions, local cache has existing sessions.
  if (remoteSessions.length === 0 && localSessions.length > 0) {
    const chronological = localSessions.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const s of chronological) {
      const messages = await sessions.history(s.id);
      await client.saveSession(s.id, {
        title: s.title,
        messages,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      });
    }
    let targetActive = null;
    const localActive = storage?.getItem?.(activeKey);
    if (localActive && localActive !== NEW_CHAT && localSessions.some(s => s.id === localActive)) {
      targetActive = localActive;
    } else if (localActive !== NEW_CHAT) {
      targetActive = localSessions.find(s => s.turnCount > 0)?.id || null;
    }
    await client.setActiveSession(targetActive);
    return {
      synced: true,
      migrated: true,
      count: chronological.length,
      activeSessionId: targetActive,
      hasSyncState: true,
    };
  }

  // Server has sessions (or both empty): server is source of truth.
  // Never overwrite non-empty server data with stale empty local data.
  if (remoteSessions.length > 0) {
    await hydrateLocalSessions(store, { owner, channel }, remoteSessions);
    const activeId = remote.activeSessionId || null;
    try {
      if (activeId) storage?.setItem?.(activeKey, activeId);
      else if (remote.hasSyncState) storage?.setItem?.(activeKey, NEW_CHAT);
    } catch { /* ignore storage errors */ }
    return {
      synced: true,
      migrated: false,
      count: remoteSessions.length,
      activeSessionId: activeId,
      hasSyncState: Boolean(remote.hasSyncState),
    };
  }

  return {
    synced: true,
    migrated: false,
    count: 0,
    activeSessionId: null,
    hasSyncState: Boolean(remote?.hasSyncState),
  };
}

export async function syncMemoriesFromCore({ client, memories, store, owner }) {
  const remote = await client.listMemories();
  const remoteMemories = Array.isArray(remote?.memories) ? remote.memories : [];
  const localMemories = await memories.list();

  // Automatic one-time migration: server has 0 memories, local cache has existing memories.
  if (remoteMemories.length === 0 && localMemories.length > 0) {
    let uploaded = 0;
    for (const m of localMemories) {
      try {
        await client.createMemory({
          id: m.id,
          text: m.text,
          source: m.source === "auto" ? "auto" : "manual",
          category: m.category || "",
          scope: m.scope || "personal",
          enabled: m.enabled !== false,
          createdAt: m.createdAt,
          updatedAt: m.updatedAt,
        });
        uploaded++;
      } catch {
        // Skip invalid/secret/over-limit legacy items so valid memories still migrate.
      }
    }
    const refreshed = await client.listMemories();
    const finalList = Array.isArray(refreshed?.memories) ? refreshed.memories : [];
    await hydrateLocalMemories(store, { owner }, finalList);
    return { synced: true, migrated: true, count: uploaded };
  }

  // Server has memories: hydrate local cache from server without overwriting server.
  if (remoteMemories.length > 0) {
    await hydrateLocalMemories(store, { owner }, remoteMemories);
    return { synced: true, migrated: false, count: remoteMemories.length };
  }

  return { synced: true, migrated: false, count: 0 };
}
