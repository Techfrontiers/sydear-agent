// Shared context builder (Stage 2.4, P1-03; cross-tab revision P2-03).
// The memory preview in the UI and the actual gateway request MUST be
// built by this one function with the same query, so what the user sees
// is exactly what is sent. Legacy free-text memory is included through
// the same path (and shown in the preview), deduplicated against
// migrated memory records.
//
// P2-03 / Final Verification: approval is bound to the EXACT memory
// text that will be sent, compared directly — never to a short hash
// (32-bit revision hashes can collide) and never to UI state alone.
// stateRevision/sentRevision are exact content strings kept for
// change detection and diagnostics. A query or scope change that
// selects memory the user has not reviewed changes the sent text,
// so it requires confirmation even when the underlying state is
// unchanged. Unseen memory is never sent silently, and
// deleted/disabled memory is absent from a fresh build.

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
  const stateRevision = JSON.stringify([
    all.map(m => [m.id, m.text, m.enabled, m.scope || "personal", m.updatedAt || 0]),
    String(legacyText || ""),
  ]);
  return {
    memories: ctx.memories,
    legacyLines,
    memoryText,
    system: baseSystem + skillsPrompt + memoryText,
    previewText: previewLines.length ? previewLines.join("\n") : "ไม่มี",
    stateRevision,
    sentRevision: scopes.join(",") + "\0" + memoryText,
    sentText: memoryText,
  };
}

export function previewSnapshot(built, query) {
  return {
    query: query || "",
    previewText: built.previewText,
    stateRevision: built.stateRevision,
    sentRevision: built.sentRevision,
    sentText: built.sentText ?? built.memoryText,
  };
}

// True when sending `built` would include (or drop) memory text the
// user has not reviewed. Exact sent-content comparison: a query or
// scope change selecting unseen memory requires confirmation even
// with unchanged underlying state, and identical hashes with
// different content can never approve each other.
export function needsMemoryConfirmation(snapshot, built, query) {
  if (!snapshot) return Boolean(built.memoryText);
  const reviewedText = snapshot.sentText ?? null;
  if (reviewedText === null) return Boolean(built.memoryText);
  return reviewedText !== built.memoryText;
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

// P1-08: approval is bound to the exact sent content, never to a
// stale snapshot. After the user confirms, context is rebuilt; a
// final rebuild immediately before dispatch revalidates once more,
// so a change after revalidation but before the gateway request
// voids the approval and the fresh set is confirmed again. When a
// dispatch callback is given it is invoked synchronously after the
// final exact-content check, with no await in between, so the
// request that leaves is the content that was just verified. No
// lock is held while waiting for the user. A round cap prevents an
// infinite confirmation loop; exhausting it approves nothing and
// dispatch is never called.
export async function resolveMemoryApproval({
  review, build, confirm, query = "", maxRounds = 5, dispatch = null,
}) {
  let built = await build();
  review.noteLatest(built, query);
  let forceConfirm = false; // sent set changed after an approval
  for (let round = 0; round <= maxRounds; round++) {
    if (forceConfirm || review.needsConfirmation(built, query)) {
      if (round === maxRounds)
        return { approved: false, built, rounds: round, exhausted: true };
      const ok = await confirm(built);
      if (!ok) return { approved: false, built, rounds: round + 1 };
      const approvedText = built.memoryText;
      const rebuilt = await build();
      review.noteLatest(rebuilt, query);
      if (rebuilt.memoryText !== approvedText) {
        built = rebuilt; // stale approval void; confirm fresh set
        forceConfirm = true;
        continue;
      }
      built = rebuilt;
      forceConfirm = false;
    }
    // Final revalidation at the dispatch boundary.
    const final = await build();
    review.noteLatest(final, query);
    if (final.memoryText !== built.memoryText) {
      built = final; // changed after revalidation; re-confirm
      forceConfirm = true;
      continue;
    }
    review.markReviewed(final, query);
    if (dispatch) {
      const dispatched = dispatch(final);
      return { approved: true, built: final, rounds: round, dispatched };
    }
    return { approved: true, built: final, rounds: round };
  }
  return { approved: false, built, rounds: maxRounds, exhausted: true };
}
