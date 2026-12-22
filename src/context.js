// Shared context builder (Stage 2.4, P1-03; cross-tab revision P2-03).
// The memory preview in the UI and the actual gateway request MUST be
// built by this one function with the same query, so what the user sees
// is exactly what is sent. Legacy free-text memory is included through
// the same path (and shown in the preview), deduplicated against
// migrated memory records.
//
// P2-03: every build carries two revisions.
// - stateRevision: the whole underlying memory state (all records +
//   legacy text), independent of query. Typing never changes it; a
//   change in another tab always does.
// - sentRevision: exactly the memory text that will be sent.
// The UI snapshots the preview it showed; before sending it rebuilds
// and asks for confirmation if the state changed AND the sent set is
// no longer the one the user saw. Unseen memory is never sent silently,
// and deleted/disabled memory is absent from the fresh build.

function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++)
    h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

export async function buildContext({
  memories, query, legacyText = "", scopes = ["personal"],
  baseSystem = "", skillsPrompt = "",
}) {
  const [ctx, all] = await Promise.all([
    memories.contextFor(query, { scopes }),
    memories.list(),
  ]);
  const known = new Set(ctx.memories.map(m => m.text.trim()));
  const legacyLines = String(legacyText || "").split("\n")
    .map(s => s.trim()).filter(line => line && !known.has(line));
  const legacy = legacyLines.join("\n");
  const memoryText = (legacy ? "\nความจำผู้ใช้: " + legacy : "") + ctx.text;
  const previewLines = [
    ...legacyLines.map(line => "- " + line + " (ความจำเดิม)"),
    ...ctx.memories.map(m => "- " + m.text),
  ];
  const stateRevision = hash(JSON.stringify([
    all.map(m => [m.id, m.text, m.enabled, m.scope || "personal", m.updatedAt || 0]),
    String(legacyText || ""),
  ]));
  return {
    memories: ctx.memories,
    legacyLines,
    memoryText,
    system: baseSystem + skillsPrompt + memoryText,
    previewText: previewLines.length ? previewLines.join("\n") : "ไม่มี",
    stateRevision,
    sentRevision: hash(scopes.join(",") + "\0" + memoryText),
  };
}

export function previewSnapshot(built, query) {
  return {
    query: query || "",
    previewText: built.previewText,
    stateRevision: built.stateRevision,
    sentRevision: built.sentRevision,
  };
}

// True when sending `built` would include (or drop) memory the user
// has not seen in the preview snapshot. Same underlying state as the
// preview never needs confirmation, even for a newly typed query.
export function needsMemoryConfirmation(snapshot, built, query) {
  if (!snapshot) return Boolean(built.memoryText);
  if (snapshot.stateRevision === built.stateRevision) return false;
  return snapshot.sentRevision !== built.sentRevision;
}

// P1-07: latest memory state is NOT user-reviewed state. Rendering a
// preview into hidden DOM (settings closed, section collapsed,
// background tab, BroadcastChannel/storage sync) only calls
// noteLatest(). markReviewed() is reserved for explicit inspection:
// opening the memory section, tapping the composer indicator, the
// user's own edit in this tab, or accepting the send confirmation.
export function createMemoryReviewState() {
  let reviewed = null;
  let latest = null;
  let latestBuilt = null;
  return {
    get reviewed() { return reviewed; },
    get latest() { return latest; },
    noteLatest(built, query = "") {
      latestBuilt = built;
      latest = previewSnapshot(built, query);
      return latest;
    },
    markReviewed(built = latestBuilt, query = "") {
      if (!built) return null;
      reviewed = previewSnapshot(built, query);
      latestBuilt = built;
      latest = reviewed;
      return reviewed;
    },
    needsConfirmation(built, query = "") {
      return needsMemoryConfirmation(reviewed, built, query);
    },
    isUnreviewed(built, query = "") {
      return Boolean(built?.memoryText) && this.needsConfirmation(built, query);
    },
  };
}

// P1-08: approval is bound to a memory revision, never to a stale
// snapshot. After the user confirms, context is rebuilt from the
// latest state before any gateway request; if the revision changed
// while the dialog was open and the sent set differs from what was
// approved, that approval is void and the fresh set is confirmed
// again. No lock is held while waiting for the user. A round cap
// prevents an infinite confirmation loop under constant churn;
// exhausting it approves nothing (caller sends no request).
export async function resolveMemoryApproval({
  review, build, confirm, query = "", maxRounds = 5,
}) {
  let built = await build();
  review.noteLatest(built, query);
  if (!review.needsConfirmation(built, query))
    return { approved: true, built, rounds: 0 };
  for (let round = 1; round <= maxRounds; round++) {
    const ok = await confirm(built);
    if (!ok) return { approved: false, built, rounds: round };
    const approvedSent = built.sentRevision;
    const rebuilt = await build();
    review.noteLatest(rebuilt, query);
    if (rebuilt.sentRevision === approvedSent) {
      // Unchanged, or only irrelevant state changed: the sent set is
      // exactly what the user approved.
      review.markReviewed(rebuilt, query);
      return { approved: true, built: rebuilt, rounds: round };
    }
    built = rebuilt; // stale approval void; confirm the fresh set
  }
  return { approved: false, built, rounds: maxRounds, exhausted: true };
}
