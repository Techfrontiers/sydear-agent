import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreRuntime } from "../src/core-server.js";
import {
  MOBILE_REDIRECT_URI, hashSecret, pkceChallengeS256, pkceMatches, parseBearerToken,
} from "../src/mobile-auth.js";

const MASTER = "22".repeat(32);

function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

async function startGatewayRuntime() {
  const dir = mkdtempSync(join(tmpdir(), "sydear-mobile-auth-"));
  const users = {
    "session-user-a": { user_id: "user-a", email: "a@example.com", display_name: "User A", credit_balance: 500 },
    "session-user-b": { user_id: "user-b", email: "b@example.com", display_name: "User B", credit_balance: 200 },
    "session-banned": { user_id: "user-banned", email: "ban@example.com", display_name: "Banned", banned: true },
  };
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v1/auth/me")) {
      const cookie = String(opts.headers?.Cookie || opts.headers?.cookie || "");
      const m = /sydear_session=([^;]+)/.exec(cookie);
      const user = m ? users[m[1]] : null;
      if (!user) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      return new Response(JSON.stringify({ user }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "unexpected upstream" }), { status: 500 });
  };
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "gateway",
      SYDEAR_CORE_MASTER_KEY: MASTER,
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:28080",
    },
    dbPath: join(dir, "mobile.db"),
    fetchImpl,
    startRoutines: false,
    jobRunPrompt: async () => ({ text: "ok" }),
  });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  const { port } = runtime.server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    runtime,
    base,
    cleanup: async () => {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function authorizeAndExchange(base, { session, state = "state-value-01" } = {}) {
  const { verifier, challenge } = pkcePair();
  const qs = new URLSearchParams({
    client_id: "sydear-android",
    redirect_uri: MOBILE_REDIRECT_URI,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
  });
  const page = await fetch(base + "/mobile/authorize?" + qs.toString(), {
    headers: { Cookie: "sydear_session=" + session },
  });
  const html = await page.text();
  const form = new URLSearchParams({
    client_id: "sydear-android",
    redirect_uri: MOBILE_REDIRECT_URI,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    response_type: "code",
    decision: "allow",
  });
  const confirm = await fetch(base + "/mobile/authorize", {
    method: "POST",
    redirect: "manual",
    headers: {
      Cookie: "sydear_session=" + session,
      Origin: base,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  return { verifier, challenge, page, html, confirm, state };
}

test("PKCE helpers accept a matching verifier and reject a mismatch", () => {
  const { verifier, challenge } = pkcePair();
  assert.equal(pkceMatches(verifier, challenge), true);
  assert.equal(pkceMatches(verifier + "x", challenge), false);
  assert.equal(parseBearerToken("Bearer syd_mob_" + "a".repeat(40)).startsWith("syd_mob_"), true);
  assert.equal(parseBearerToken("Bearer not-a-mobile-token"), "");
  assert.equal(hashSecret("abc"), createHash("sha256").update("abc").digest("hex"));
});

test("mobile authorize page requires a valid SYDEAR session cookie", async () => {
  const ctx = await startGatewayRuntime();
  try {
    const { challenge } = pkcePair();
    const qs = new URLSearchParams({
      client_id: "sydear-android",
      redirect_uri: MOBILE_REDIRECT_URI,
      state: "state-value-01",
      code_challenge: challenge,
      code_challenge_method: "S256",
      response_type: "code",
    });
    const anon = await fetch(ctx.base + "/mobile/authorize?" + qs.toString());
    assert.equal(anon.status, 401);
    const html = await anon.text();
    assert.match(html, /เข้าสู่ระบบด้วย SYDEAR/);
    assert.match(html, /SYDEAR Console/);
    assert.doesNotMatch(html, /sydear_session/);
  } finally {
    await ctx.cleanup();
  }
});

test("authorization code + PKCE issues a revocable bearer token for the same user", async () => {
  const ctx = await startGatewayRuntime();
  try {
    const flow = await authorizeAndExchange(ctx.base, { session: "session-user-a" });
    assert.equal(flow.page.status, 200);
    assert.match(flow.html, /อนุญาตและกลับไปที่แอป/);
    assert.equal(flow.confirm.status, 302);
    const location = flow.confirm.headers.get("location") || "";
    assert.match(location, /^sydearagent:\/\/auth\/callback\?/);
    const redirected = new URL(location);
    assert.equal(redirected.searchParams.get("state"), flow.state);
    const code = redirected.searchParams.get("code");
    assert.ok(code);

    const tokenRes = await fetch(ctx.base + "/api/mobile/token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: flow.verifier,
        redirect_uri: MOBILE_REDIRECT_URI,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenBody = await tokenRes.json();
    assert.equal(tokenBody.token_type, "Bearer");
    assert.match(tokenBody.access_token, /^syd_mob_/);
    assert.equal(tokenBody.user.user_id, "user-a");

    const me = await fetch(ctx.base + "/api/me", {
      headers: { Authorization: "Bearer " + tokenBody.access_token },
    });
    assert.equal(me.status, 200);
    const meBody = await me.json();
    assert.equal(meBody.userId, "user-a");
    assert.equal(meBody.email, "a@example.com");

    const models = await fetch(ctx.base + "/api/models", {
      headers: { Authorization: "Bearer " + tokenBody.access_token },
    });
    assert.equal(models.status, 200);
    const modelBody = await models.json();
    assert.ok(Array.isArray(modelBody.models) && modelBody.models.includes("glm-5.3-flash"));

    const chats = await fetch(ctx.base + "/api/chats", {
      headers: { Authorization: "Bearer " + tokenBody.access_token },
    });
    assert.equal(chats.status, 200);

    const put = await fetch(ctx.base + "/api/identity", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + tokenBody.access_token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ agent_name: "มือถือเอ" }),
    });
    assert.equal(put.status, 200);

    const reused = await fetch(ctx.base + "/api/mobile/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: flow.verifier,
        redirect_uri: MOBILE_REDIRECT_URI,
      }),
    });
    assert.equal(reused.status, 400);

    const revoke = await fetch(ctx.base + "/api/mobile/revoke", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + tokenBody.access_token,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(revoke.status, 200);
    const after = await fetch(ctx.base + "/api/me", {
      headers: { Authorization: "Bearer " + tokenBody.access_token },
    });
    assert.equal(after.status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test("mobile bearer tokens stay isolated per user and never fall back to cookies", async () => {
  const ctx = await startGatewayRuntime();
  try {
    const flowA = await authorizeAndExchange(ctx.base, { session: "session-user-a", state: "state-user-a1" });
    const codeA = new URL(flowA.confirm.headers.get("location")).searchParams.get("code");
    const tokA = await (await fetch(ctx.base + "/api/mobile/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: codeA,
        code_verifier: flowA.verifier,
        redirect_uri: MOBILE_REDIRECT_URI,
      }),
    })).json();

    await fetch(ctx.base + "/api/sessions/secret-a", {
      method: "PUT",
      headers: {
        Authorization: "Bearer " + tokA.access_token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Secret A", messages: [{ role: "user", content: "ของเอ" }] }),
    });

    const flowB = await authorizeAndExchange(ctx.base, { session: "session-user-b", state: "state-user-b1" });
    const codeB = new URL(flowB.confirm.headers.get("location")).searchParams.get("code");
    const tokB = await (await fetch(ctx.base + "/api/mobile/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: codeB,
        code_verifier: flowB.verifier,
        redirect_uri: MOBILE_REDIRECT_URI,
      }),
    })).json();

    const stolen = await fetch(ctx.base + "/api/sessions/secret-a", {
      headers: { Authorization: "Bearer " + tokB.access_token },
    });
    assert.equal(stolen.status, 404);

    const cookieStillWorks = await fetch(ctx.base + "/api/me", {
      headers: { Cookie: "sydear_session=session-user-a" },
    });
    assert.equal(cookieStillWorks.status, 200);

    const badBearerWithCookie = await fetch(ctx.base + "/api/me", {
      headers: {
        Authorization: "Bearer syd_mob_" + "b".repeat(40),
        Cookie: "sydear_session=session-user-a",
      },
    });
    assert.equal(badBearerWithCookie.status, 401);

    const cookieCsrf = await fetch(ctx.base + "/api/memories", {
      method: "POST",
      headers: {
        Cookie: "sydear_session=session-user-a",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "csrf" }),
    });
    assert.equal(cookieCsrf.status, 403);
  } finally {
    await ctx.cleanup();
  }
});

test("rejects open redirects, wrong PKCE, banned users, and invalid authorize params", async () => {
  const ctx = await startGatewayRuntime();
  try {
    const { verifier, challenge } = pkcePair();
    const badRedirect = await fetch(ctx.base + "/mobile/authorize?" + new URLSearchParams({
      client_id: "sydear-android",
      redirect_uri: "https://evil.example/callback",
      state: "state-value-01",
      code_challenge: challenge,
      code_challenge_method: "S256",
      response_type: "code",
    }), { headers: { Cookie: "sydear_session=session-user-a" } });
    assert.equal(badRedirect.status, 400);

    const banned = await fetch(ctx.base + "/mobile/authorize?" + new URLSearchParams({
      client_id: "sydear-android",
      redirect_uri: MOBILE_REDIRECT_URI,
      state: "state-value-01",
      code_challenge: challenge,
      code_challenge_method: "S256",
      response_type: "code",
    }), { headers: { Cookie: "sydear_session=session-banned" } });
    assert.equal(banned.status, 401);

    const flow = await authorizeAndExchange(ctx.base, { session: "session-user-a", state: "state-value-99" });
    const code = new URL(flow.confirm.headers.get("location")).searchParams.get("code");
    const badPkce = await fetch(ctx.base + "/api/mobile/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: MOBILE_REDIRECT_URI,
      }),
    });
    assert.equal(badPkce.status, 400);
  } finally {
    await ctx.cleanup();
  }
});
