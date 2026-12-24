// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P13 account/authentication callback boundaries and connection
 *   intermediate state on the installed Windows client.
 * Cases: CLIENT-GAP-03, CLIENT-GAP-04, CLIENT-GAP-05, CLIENT-GAP-06, E2E-DIM-03-01.
 * Steps:
 *   1. Drive the real installed renderer through the single-use ticket callback
 *      with a loopback account-service double (ticket/refresh/logout/me).
 *   2. Interrupt the exchange with a reload and assert no half-signed-in state
 *      and no replay of a stripped ticket.
 *   3. Exercise expired-session refresh timeout/401/rotation and local sign-out
 *      while the revoke endpoint fails.
 *   4. Observe the proxy connection-test middle state before its verdict.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached
 *   via CDP with isolated userData/dataDir.
 * Type: mocked
 * LLM: No model calls.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback account-service double only.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Test-owned loopback services and isolated app state.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./installed-fixture.js";
import type { InstalledProduct } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";
import {
  accountSessionFixture,
  randomSuffix,
  readClientIdentity,
  routePageToMock,
  startLoopbackMock,
  writeClientIdentity,
  type ClientIdentity,
  type LoopbackMock,
  type MockReply,
  type MockRequest,
} from "./system-dedup-helpers.js";

const ACCOUNT_URL_PATTERN = /\/v1\/(?:auth\/|me(?:\/|$|\?)|models(?:\/|$|\?)|credits\/)/;
const ACCOUNT_PATTERNS: Array<string | RegExp> = [
  ACCOUNT_URL_PATTERN,
  "**/api/evolve/status",
  "**/api/bootstrap/local-token",
];

const nowIso = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();

function accountUser(suffix: string, displayName = `Dedup ${suffix}`): Record<string, unknown> {
  return {
    id: 1001,
    openid: `open-${suffix}`,
    openidTail: suffix.slice(-4),
    displayName,
    avatarUrl: null,
    email: `dedup-${suffix}@example.test`,
    status: 0,
    createdAt: nowIso(-86_400_000),
    lastLoginAt: nowIso(),
  };
}

function creditSummary(): Record<string, unknown> {
  return {
    balance: 42000,
    balanceCredits: 42,
    frozen: 0,
    frozenCredits: 0,
    totalEarned: 42000,
    totalEarnedCredits: 42,
    totalSpent: 0,
    totalSpentCredits: 0,
    updatedAt: nowIso(),
  };
}

function sessionBody(suffix: string, accessToken = `access-${suffix}`, refreshToken = `refresh-${suffix}`): Record<string, unknown> {
  return {
    accessToken,
    accessExpiresIn: 3600,
    refreshToken,
    refreshExpiresAt: nowIso(30 * 86_400_000),
    isNewUser: false,
    user: accountUser(suffix),
    credit: creditSummary(),
  };
}

function meBody(suffix: string): Record<string, unknown> {
  return {
    user: accountUser(suffix),
    credit: creditSummary(),
    onlineSessions: 1,
    activeSessions: 1,
    currentSessionId: `session-${suffix}`,
  };
}

function jsonReply(body: unknown, status = 200): MockReply {
  return { status, body: JSON.stringify(body) };
}

/** Common same-origin/signed-out stubs plus a per-test account-service handler. */
async function startAccountMock(
  product: InstalledProduct,
  extra: (request: MockRequest) => Promise<MockReply | undefined> | MockReply | undefined,
): Promise<LoopbackMock> {
  return startLoopbackMock(async (rawRequest) => {
    const request = { ...rawRequest, path: rawRequest.path.replace(/^\/accounts(?=\/)/, "") };
    if (request.path === "/api/evolve/status") return jsonReply({ state: "unavailable", sandbox: null });
    if (request.path === "/api/bootstrap/local-token") return jsonReply({ token: product.token });
    if (request.path === "/v1/me") return jsonReply(meBody("default"));
    if (request.path === "/v1/models") return jsonReply({ data: [] });
    const handled = await extra(request);
    if (handled) return handled;
    return jsonReply({ error: `unexpected ${request.method} ${request.path}` }, 404);
  });
}

async function installAccountRoutes(page: Page, mock: LoopbackMock): Promise<void> {
  for (const pattern of ACCOUNT_PATTERNS) await routePageToMock(page, pattern, mock);
}

async function restoreSignedInWorkspace(
  page: Page,
  product: InstalledProduct,
  identity: ClientIdentity,
  mock: LoopbackMock,
): Promise<void> {
  for (const pattern of ACCOUNT_PATTERNS) {
    if (pattern === "**/api/evolve/status") continue;
    await page.unroute(pattern).catch(() => undefined);
  }
  const restored: ClientIdentity = { ...identity, token: identity.token ?? product.token };
  // Return to the app origin first: a main-process 401 can leave the window on file:///fallback.html,
  // where localStorage belongs to a different origin and would not seed the SPA.
  await page.goto(product.desktop).catch(() => undefined);
  await writeClientIdentity(page, restored).catch(() => undefined);
  await page.goto(product.desktop).catch(() => undefined);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
  // Keep the status poll stubbed until the authenticated shell is mounted, otherwise the
  // signed-out poll's 401 makes the Electron main process swap in fallback.html.
  await page.unroute("**/api/evolve/status").catch(() => undefined);
  await mock.close().catch(() => undefined);
}

test.describe("P13 account callback, refresh, sign-out, and connection intermediate states", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-03 callback consumes a ticket once, strips sensitive fragment, rejects missing/wrong ticket, and allows a clean re-login", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const ticketCalls: string[] = [];
    const consumed = new Set<string>();
    const validTicket = `ticket-${suffix}`;
    const mock = await startAccountMock(product, (request) => {
      if (request.path === "/v1/auth/ticket") {
        const ticket = String((JSON.parse(request.body || "{}") as { ticket?: string }).ticket ?? "");
        ticketCalls.push(ticket);
        if (consumed.has(ticket)) {
          return jsonReply({ error: { code: "TICKET_CONSUMED", message: "ticket already consumed" } }, 409);
        }
        consumed.add(ticket);
        return jsonReply(sessionBody(suffix));
      }
      if (request.path === "/v1/me") return jsonReply(meBody(suffix));
      return undefined;
    });
    await installAccountRoutes(page, mock);

    try {
      await prepareDesktopPage(page, product);
      await writeClientIdentity(page, { token: null, localSession: null, shellSession: null });

      // 1) First callback consumes the ticket exactly once and clears the fragment.
      await page.goto(`${product.desktop}/?account=1#auth-ticket=${validTicket}`);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => ticketCalls).toEqual([validTicket]);
      await expect.poll(() => page.url()).not.toContain("auth-ticket");
      await expect(page.locator(".login-page")).toContainText(`Dedup ${suffix}`);

      // 2) Reload must not replay the stripped ticket; the cached session settles cleanly.
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      expect(ticketCalls).toEqual([validTicket]);
      expect(page.url()).not.toContain("auth-ticket");

      // 3) Replaying the consumed ticket is refused and leaves no half session.
      await writeClientIdentity(page, { token: null, localSession: null, shellSession: null });
      await page.goto(`${product.desktop}/?account=1#auth-ticket=${validTicket}`);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => ticketCalls.length).toBe(2);
      await expect.poll(() => page.url()).not.toContain("auth-ticket");
      const afterReplay = await readClientIdentity(page);
      expect(afterReplay.localSession ?? afterReplay.shellSession).toBeNull();
      await expect(page.locator(".login-page").getByRole("button", { name: /重试|Retry/ })).toBeVisible();

      // 4) A missing ticket and an explicit deny callback never create a session.
      await page.goto(`${product.desktop}/?account=1#auth-ticket=`);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(500);
      const missingState = await readClientIdentity(page);
      expect(missingState.localSession ?? missingState.shellSession).toBeNull();
      const callsAfterMissing = ticketCalls.length;
      await page.goto(`${product.desktop}/?account=1#error=access_denied`);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => page.url()).not.toContain("access_denied");
      expect(ticketCalls.length).toBe(callsAfterMissing);

      // 5) A fresh ticket still signs in after the failed attempts.
      const freshTicket = `fresh-${suffix}`;
      await page.goto(`${product.desktop}/?account=1#auth-ticket=${freshTicket}`);
      await expect.poll(() => ticketCalls).toContain(freshTicket);
      await expect(page.locator(".login-page")).toContainText(`Dedup ${suffix}`, { timeout: 30_000 });
      const stored = await readClientIdentity(page);
      expect(stored.localSession ?? stored.shellSession).toContain(`access-${suffix}`);
    } finally {
      await restoreSignedInWorkspace(page, product, identity, mock);
    }
  });

  test("CLIENT-GAP-04 reloading while the callback exchange is pending leaves no half-signed-in session and the fresh attempt succeeds once", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const ticketCalls: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((done) => { releaseFirst = done; });
    let firstDelayed = true;
    const mock = await startAccountMock(product, async (request) => {
      if (request.path === "/v1/auth/ticket") {
        const ticket = String((JSON.parse(request.body || "{}") as { ticket?: string }).ticket ?? "");
        ticketCalls.push(ticket);
        if (firstDelayed) {
          firstDelayed = false;
          await firstGate;
          return jsonReply(sessionBody(suffix, `stale-access-${suffix}`, `stale-refresh-${suffix}`));
        }
        return jsonReply(sessionBody(suffix));
      }
      if (request.path === "/v1/me") return jsonReply(meBody(suffix));
      return undefined;
    });
    await installAccountRoutes(page, mock);

    try {
      await prepareDesktopPage(page, product);
      await writeClientIdentity(page, { token: null, localSession: null, shellSession: null });

      await page.goto(`${product.desktop}/?account=1#auth-ticket=slow-${suffix}`);
      await expect.poll(() => ticketCalls).toEqual([`slow-${suffix}`]);
      // Fragment is stripped before the exchange resolves, so a reload cannot replay it.
      await expect.poll(() => page.url()).not.toContain("slow-");

      await page.reload();
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      const afterReload = await readClientIdentity(page);
      expect(afterReload.localSession ?? afterReload.shellSession).toBeNull();
      releaseFirst();
      await page.waitForTimeout(600);
      expect(ticketCalls).toEqual([`slow-${suffix}`]);
      const afterLateResponse = await readClientIdentity(page);
      expect(afterLateResponse.localSession ?? afterLateResponse.shellSession).toBeNull();

      // Fresh attempt after the interruption settles once with the new session.
      await page.goto(`${product.desktop}/?account=1#auth-ticket=fresh-${suffix}`);
      await expect(page.locator(".login-page")).toContainText(`Dedup ${suffix}`, { timeout: 30_000 });
      expect(ticketCalls).toEqual([`slow-${suffix}`, `fresh-${suffix}`]);
      const settled = await readClientIdentity(page);
      const raw = settled.localSession ?? settled.shellSession ?? "";
      expect(raw).toContain(`access-${suffix}`);
      expect(raw).not.toContain(`stale-access-${suffix}`);
    } finally {
      releaseFirst();
      await restoreSignedInWorkspace(page, product, identity, mock);
    }
  });

  test("CLIENT-GAP-05 expired session refresh distinguishes timeout, denial, and rotation without sending the old token", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    let refreshMode: "timeout" | "denied" | "rotate" = "timeout";
    const refreshCalls: string[] = [];
    const meAuthHeaders: string[] = [];
    const expiredSession = accountSessionFixture({
      accessToken: `old-access-${suffix}`,
      refreshToken: `old-refresh-${suffix}`,
      accessExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      displayName: `Dedup ${suffix}`,
    });
    const mock = await startAccountMock(product, async (request) => {
      if (request.path === "/v1/auth/refresh") {
        refreshCalls.push(String((JSON.parse(request.body || "{}") as { refreshToken?: string }).refreshToken ?? ""));
        if (refreshMode === "timeout") {
          await new Promise((done) => setTimeout(done, 600));
          return jsonReply({ error: { message: "refresh gateway timeout" } }, 504);
        }
        if (refreshMode === "denied") {
          return jsonReply({ error: { code: "REFRESH_REVOKED", message: "refresh token revoked" } }, 401);
        }
        return jsonReply(sessionBody(suffix, `new-access-${suffix}`, `new-refresh-${suffix}`));
      }
      if (request.path === "/v1/me") {
        const authorization = String(request.headers.authorization ?? "");
        meAuthHeaders.push(authorization);
        if (refreshMode === "rotate" && authorization !== `Bearer new-access-${suffix}`) {
          return jsonReply({ error: { message: "stale access token" } }, 401);
        }
        return jsonReply(meBody(suffix));
      }
      return undefined;
    });
    await installAccountRoutes(page, mock);

    try {
      await prepareDesktopPage(page, product);

      // Phase A: refresh timeout keeps the cached record but never calls /v1/me with the old token.
      refreshMode = "timeout";
      await writeClientIdentity(page, { token: null, localSession: JSON.stringify(expiredSession), shellSession: JSON.stringify(expiredSession) });
      await page.goto(product.desktop);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".login-page").getByRole("button", { name: /重试|Retry/ })).toBeVisible({ timeout: 30_000 });
      expect(refreshCalls.length).toBeGreaterThanOrEqual(1);
      expect(refreshCalls.every((call) => call === `old-refresh-${suffix}`)).toBe(true);
      expect(meAuthHeaders).toEqual([]);
      const cached = await readClientIdentity(page);
      expect(cached.localSession ?? cached.shellSession).toContain(`old-refresh-${suffix}`);

      // Phase B: a denied refresh clears the local session and returns to the entry step.
      const callsBeforeDenied = refreshCalls.length;
      refreshMode = "denied";
      await page.reload();
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => {
        const state = await readClientIdentity(page);
        return state.localSession === null && state.shellSession === null;
      }, { timeout: 30_000 }).toBe(true);
      expect(refreshCalls.length).toBeGreaterThan(callsBeforeDenied);
      expect(refreshCalls.slice(callsBeforeDenied).every((call) => call === `old-refresh-${suffix}`)).toBe(true);
      expect(meAuthHeaders).toEqual([]);

      // Phase C: rotation writes the new pair and subsequent /v1/me uses only the new access token.
      refreshMode = "rotate";
      await writeClientIdentity(page, { token: null, localSession: JSON.stringify(expiredSession), shellSession: JSON.stringify(expiredSession) });
      await page.goto(product.desktop);
      await expect.poll(async () => {
        const state = await readClientIdentity(page);
        return state.localSession ?? state.shellSession ?? "";
      }, { timeout: 30_000 }).toContain(`new-refresh-${suffix}`);
      const rotated = await readClientIdentity(page);
      const rotatedRaw = rotated.localSession ?? rotated.shellSession ?? "";
      expect(rotatedRaw).toContain(`new-access-${suffix}`);
      expect(rotatedRaw).toContain(`new-refresh-${suffix}`);
      expect(meAuthHeaders.every((header) => header === `Bearer new-access-${suffix}`)).toBe(true);
      expect(meAuthHeaders.some((header) => header.includes(`old-access-${suffix}`))).toBe(false);
      await expect.poll(async () => (await readClientIdentity(page)).token, { timeout: 30_000 }).toBe(product.token);
    } finally {
      await restoreSignedInWorkspace(page, product, identity, mock);
    }
  });

  test("CLIENT-GAP-06 sign-out clears the local account session even when revoke returns 500 or the network drops", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    let logoutMode: "500" | "offline" = "500";
    const logoutHeaders: string[] = [];
    const session = accountSessionFixture({ displayName: `Dedup ${suffix}` });
    const mock = await startAccountMock(product, (request) => {
      if (request.path === "/v1/auth/logout") {
        logoutHeaders.push(String(request.headers.authorization ?? ""));
        if (logoutMode === "offline") return jsonReply({ error: { message: "revoke service unreachable" } }, 503);
        return jsonReply({ error: { message: "revoke temporarily unavailable" } }, 500);
      }
      if (request.path === "/v1/me") return jsonReply(meBody(suffix));
      return undefined;
    });
    await installAccountRoutes(page, mock);

    const openAccountPage = async () => {
      await page.goto(product.desktop);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await page.locator(".rail-user").click();
      await expect(page.locator(".account-page")).toBeVisible({ timeout: 30_000 });
    };
    const confirmSignOut = async () => {
      await page.locator(".account-signout").click();
      const modal = page.locator(".modal-panel").filter({ hasText: "确认退出华为账号" });
      await expect(modal).toBeVisible();
      await modal.getByRole("button", { name: "退出登录", exact: true }).click();
    };
    const localSessionCleared = async () => {
      const state = await readClientIdentity(page);
      return state.localSession === null && state.shellSession === null;
    };

    try {
      await prepareDesktopPage(page, product);

      // Revoke endpoint returns 500: local state must still be cleared.
      await writeClientIdentity(page, { ...identity, localSession: JSON.stringify(session), shellSession: JSON.stringify(session) });
      await openAccountPage();
      await confirmSignOut();
      await expect.poll(localSessionCleared, { timeout: 30_000 }).toBe(true);
      expect(logoutHeaders).toEqual([`Bearer ${session.accessToken}`]);
      await expect(page.locator(".account-signedout, .account-signin").first()).toBeVisible({ timeout: 15_000 });

      // Revoke service unreachable: same local outcome, one revoke attempt.
      logoutMode = "offline";
      await writeClientIdentity(page, { ...identity, localSession: JSON.stringify(session), shellSession: JSON.stringify(session) });
      await openAccountPage();
      await confirmSignOut();
      await expect.poll(localSessionCleared, { timeout: 30_000 }).toBe(true);
      expect(logoutHeaders).toHaveLength(2);
      await expect(page.locator(".account-signedout, .account-signin").first()).toBeVisible({ timeout: 15_000 });
    } finally {
      await restoreSignedInWorkspace(page, product, identity, mock);
    }
  });

  test("E2E-DIM-03-01 proxy connection test shows the pending middle state before resolving to success or failure", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const proxyName = `Dedup Proxy ${suffix}`;
    const beforeProxies = await product.api("/api/proxy/settings");
    let releaseTest!: () => void;
    const gate = new Promise<void>((done) => { releaseTest = done; });
    let mode: "ok" | "fail" = "ok";
    const mock = await startLoopbackMock(async (request) => {
      if (request.path !== "/api/proxy/test") return jsonReply({ error: "unexpected" }, 404);
      await gate;
      if (mode === "ok") {
        return jsonReply({ ok: true, elapsedMs: 34, message: "ok", target: "http://127.0.0.1/" });
      }
      return jsonReply({ ok: false, message: "connect ECONNREFUSED 127.0.0.1:9", elapsedMs: 0, target: "http://127.0.0.1/" });
    });
    await routePageToMock(page, "**/api/proxy/test", mock);

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(proxyName);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill("http://127.0.0.1:60407/");
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });

      const testAll = dialog.getByRole("button", { name: "测试连接", exact: true }).first();
      await testAll.click();
      await expect.poll(() => mock.requests.filter((request) => request.path === "/api/proxy/test").length).toBeGreaterThanOrEqual(1);
      const row = dialog.locator(".proxy-server-row").filter({ hasText: proxyName });
      await expect(row.locator(".proxy-status.is-testing")).toContainText("连接测试中", { timeout: 10_000 });
      await expect(testAll).toBeDisabled();
      releaseTest();
      await expect(row.locator(".proxy-status.is-ok")).toHaveText("34ms", { timeout: 15_000 });
      await expect(testAll).toBeEnabled();

      // Failure verdict replaces the pending state without leaving a spinner behind.
      mode = "fail";
      await testAll.click();
      await expect.poll(() => mock.requests.filter((request) => request.path === "/api/proxy/test").length).toBeGreaterThanOrEqual(2);
      await expect(row.locator(".proxy-status.is-failed")).toContainText("连接失败", { timeout: 15_000 });
      await expect(row.locator(".proxy-status.is-failed")).toContainText("ECONNREFUSED");
      await expect(row.locator(".proxy-status.is-testing")).toHaveCount(0);
      await closeSettings(page, dialog);
    } finally {
      releaseTest();
      await page.unroute("**/api/proxy/test").catch(() => undefined);
      await mock.close().catch(() => undefined);
      await product.api("/api/proxy/settings", beforeProxies, "PUT").catch(() => undefined);
    }
  });
});
