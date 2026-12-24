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
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test } from "./installed-fixture.js";
import { P0_TAGS, closeSettings, openSettingsTab, prepareDesktopPage } from "./system-p0-helpers.js";
import {
  accountSessionFixture,
  randomSuffix,
  readClientIdentity,
  writeClientIdentity,
  type ClientIdentity,
} from "./system-dedup-helpers.js";
import type { InstalledProduct } from "./installed-fixture.js";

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

function jsonRoute(status: number, body: unknown): { status: number; contentType: string; body: string } {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

async function restoreSignedInWorkspace(
  page: Page,
  product: InstalledProduct,
  identity: ClientIdentity,
  patterns: string[],
): Promise<void> {
  for (const pattern of patterns) await page.unroute(pattern).catch(() => undefined);
  await writeClientIdentity(page, identity).catch(() => undefined);
  await page.goto(product.desktop).catch(() => undefined);
  await page.reload().catch(() => undefined);
  await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
}

test.describe("P13 account callback, refresh, sign-out, and connection intermediate states", { tag: [...P0_TAGS] }, () => {
  test("CLIENT-GAP-03 callback consumes a ticket once, strips sensitive fragment, rejects missing/wrong ticket, and allows a clean re-login", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const patterns = ["**/v1/auth/ticket", "**/v1/me", "**/api/bootstrap/local-token"];
    const ticketCalls: string[] = [];
    const consumed = new Set<string>();
    const validTicket = `ticket-${suffix}`;

    await page.route("**/v1/auth/ticket", async (route) => {
      const payload = route.request().postDataJSON() as { ticket?: string };
      const ticket = String(payload?.ticket ?? "");
      ticketCalls.push(ticket);
      if (consumed.has(ticket)) {
        await route.fulfill(jsonRoute(409, { error: { code: "TICKET_CONSUMED", message: "ticket already consumed" } }));
        return;
      }
      consumed.add(ticket);
      await route.fulfill(jsonRoute(200, sessionBody(suffix)));
    });
    await page.route("**/v1/me", (route) => route.fulfill(jsonRoute(200, meBody(suffix))));
    await page.route("**/api/bootstrap/local-token", (route) => route.fulfill(jsonRoute(200, { token: product.token })));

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
      expect((await readClientIdentity(page)).localSession ?? (await readClientIdentity(page)).shellSession).toBeNull();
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
      await restoreSignedInWorkspace(page, product, identity, patterns);
    }
  });

  test("CLIENT-GAP-04 reloading while the callback exchange is pending leaves no half-signed-in session and the fresh attempt succeeds once", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const patterns = ["**/v1/auth/ticket", "**/v1/me", "**/api/bootstrap/local-token"];
    const ticketCalls: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((done) => { releaseFirst = done; });
    let firstDelayed = true;

    await page.route("**/v1/auth/ticket", async (route) => {
      const payload = route.request().postDataJSON() as { ticket?: string };
      const ticket = String(payload?.ticket ?? "");
      ticketCalls.push(ticket);
      if (firstDelayed) {
        firstDelayed = false;
        await firstGate;
        await route.fulfill(jsonRoute(200, sessionBody(suffix, `stale-access-${suffix}`, `stale-refresh-${suffix}`))).catch(() => undefined);
        return;
      }
      await route.fulfill(jsonRoute(200, sessionBody(suffix)));
    });
    await page.route("**/v1/me", (route) => route.fulfill(jsonRoute(200, meBody(suffix))));
    await page.route("**/api/bootstrap/local-token", (route) => route.fulfill(jsonRoute(200, { token: product.token })));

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
      await restoreSignedInWorkspace(page, product, identity, patterns);
    }
  });

  test("CLIENT-GAP-05 expired session refresh distinguishes timeout, denial, and rotation without sending the old token", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const patterns = ["**/v1/auth/refresh", "**/v1/me", "**/api/bootstrap/local-token", "**/v1/models"];
    let refreshMode: "timeout" | "denied" | "rotate" = "timeout";
    const refreshCalls: string[] = [];
    const meAuthHeaders: string[] = [];
    const expiredSession = accountSessionFixture({
      accessToken: `old-access-${suffix}`,
      refreshToken: `old-refresh-${suffix}`,
      accessExpiresAt: Date.now() - 60_000,
      displayName: `Dedup ${suffix}`,
    });

    await page.route("**/v1/auth/refresh", async (route) => {
      const body = route.request().postDataJSON() as { refreshToken?: string };
      refreshCalls.push(String(body?.refreshToken ?? ""));
      if (refreshMode === "timeout") {
        await new Promise((done) => setTimeout(done, 800));
        await route.fulfill(jsonRoute(504, { error: { message: "refresh gateway timeout" } }));
        return;
      }
      if (refreshMode === "denied") {
        await route.fulfill(jsonRoute(401, { error: { code: "REFRESH_REVOKED", message: "refresh token revoked" } }));
        return;
      }
      await route.fulfill(jsonRoute(200, sessionBody(suffix, `new-access-${suffix}`, `new-refresh-${suffix}`)));
    });
    await page.route("**/v1/me", async (route) => {
      const authorization = route.request().headers().authorization ?? "";
      meAuthHeaders.push(authorization);
      if (refreshMode === "rotate" && authorization !== `Bearer new-access-${suffix}`) {
        await route.fulfill(jsonRoute(401, { error: { message: "stale access token" } }));
        return;
      }
      await route.fulfill(jsonRoute(200, meBody(suffix)));
    });
    await page.route("**/v1/models", (route) => route.fulfill(jsonRoute(200, { data: [] })));
    await page.route("**/api/bootstrap/local-token", (route) => route.fulfill(jsonRoute(200, { token: product.token })));

    try {
      await prepareDesktopPage(page, product);

      // Phase A: refresh timeout keeps the cached record but never calls /v1/me with the old token.
      refreshMode = "timeout";
      await writeClientIdentity(page, { token: null, localSession: JSON.stringify(expiredSession), shellSession: JSON.stringify(expiredSession) });
      await page.goto(product.desktop);
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(".login-page").getByRole("button", { name: /重试|Retry/ })).toBeVisible({ timeout: 30_000 });
      expect(refreshCalls).toEqual([`old-refresh-${suffix}`]);
      expect(meAuthHeaders).toEqual([]);
      const cached = await readClientIdentity(page);
      expect(cached.localSession ?? cached.shellSession).toContain(`old-refresh-${suffix}`);

      // Phase B: a denied refresh clears the local session and returns to the entry step.
      refreshMode = "denied";
      await page.reload();
      await expect(page.locator(".login-page")).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => {
        const state = await readClientIdentity(page);
        return state.localSession === null && state.shellSession === null;
      }, { timeout: 30_000 }).toBe(true);
      expect(refreshCalls).toEqual([`old-refresh-${suffix}`, `old-refresh-${suffix}`]);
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
      expect(meAuthHeaders).toEqual([`Bearer new-access-${suffix}`]);
      expect(meAuthHeaders.some((header) => header.includes(`old-access-${suffix}`))).toBe(false);
      await expect.poll(async () => (await readClientIdentity(page)).token, { timeout: 30_000 }).toBe(product.token);
    } finally {
      await restoreSignedInWorkspace(page, product, identity, patterns);
    }
  });

  test("CLIENT-GAP-06 sign-out clears the local account session even when revoke returns 500 or the network drops", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const identity = await readClientIdentity(page);
    const patterns = ["**/v1/auth/logout", "**/v1/me", "**/v1/models"];
    let logoutMode: "500" | "offline" = "500";
    const logoutHeaders: string[] = [];
    const session = accountSessionFixture({ displayName: `Dedup ${suffix}` });

    await page.route("**/v1/auth/logout", async (route) => {
      logoutHeaders.push(route.request().headers().authorization ?? "");
      if (logoutMode === "offline") {
        await route.abort("failed");
        return;
      }
      await route.fulfill(jsonRoute(500, { error: { message: "revoke temporarily unavailable" } }));
    });
    await page.route("**/v1/me", (route) => route.fulfill(jsonRoute(200, meBody(suffix))));
    await page.route("**/v1/models", (route) => route.fulfill(jsonRoute(200, { data: [] })));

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

      // Network down on revoke: same local outcome, one revoke attempt.
      logoutMode = "offline";
      await writeClientIdentity(page, { ...identity, localSession: JSON.stringify(session), shellSession: JSON.stringify(session) });
      await openAccountPage();
      await confirmSignOut();
      await expect.poll(localSessionCleared, { timeout: 30_000 }).toBe(true);
      expect(logoutHeaders).toHaveLength(2);
      await expect(page.locator(".account-signedout, .account-signin").first()).toBeVisible({ timeout: 15_000 });
    } finally {
      await restoreSignedInWorkspace(page, product, identity, patterns);
    }
  });

  test("E2E-DIM-03-01 proxy connection test shows the pending middle state before resolving to success or failure", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const proxyName = `Dedup Proxy ${suffix}`;
    const proxyServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((done) => proxyServer.listen(0, "127.0.0.1", done));
    const port = (proxyServer.address() as AddressInfo).port;
    const beforeProxies = await product.api("/api/proxy/settings");
    let releaseTest!: () => void;
    const gate = new Promise<void>((done) => { releaseTest = done; });
    let testCalls = 0;
    let mode: "ok" | "fail" = "ok";

    await page.route("**/api/proxy/test", async (route) => {
      testCalls += 1;
      await gate;
      if (mode === "ok") {
        await route.fulfill(jsonRoute(200, { ok: true, elapsedMs: 34 }));
        return;
      }
      await route.fulfill(jsonRoute(200, { ok: false, message: "connect ECONNREFUSED 127.0.0.1:9" }));
    });

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "网络代理");
      await dialog.getByRole("button", { name: "新增代理", exact: true }).click();
      await dialog.getByRole("textbox", { name: /名称/ }).fill(proxyName);
      await dialog.getByRole("textbox", { name: /地址|URL/ }).fill(`http://127.0.0.1:${port}`);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(dialog).toContainText(proxyName, { timeout: 15_000 });

      const testAll = dialog.getByRole("button", { name: "测试连接", exact: true }).first();
      await testAll.click();
      const row = dialog.locator(".proxy-server-row").filter({ hasText: proxyName });
      await expect(row.locator(".proxy-status.is-testing")).toContainText("连接测试中", { timeout: 10_000 });
      await expect(testAll).toBeDisabled();
      releaseTest();
      await expect(row.locator(".proxy-status.is-ok")).toHaveText("34ms", { timeout: 15_000 });
      await expect(testAll).toBeEnabled();

      // Failure verdict replaces the pending state without leaving a spinner behind.
      mode = "fail";
      await testAll.click();
      await expect.poll(() => testCalls).toBe(2);
      releaseTest();
      await expect(row.locator(".proxy-status.is-failed")).toContainText("连接失败", { timeout: 15_000 });
      await expect(row.locator(".proxy-status.is-failed")).toContainText("ECONNREFUSED");
      await expect(row.locator(".proxy-status.is-testing")).toHaveCount(0);
      await closeSettings(page, dialog);
    } finally {
      releaseTest();
      await page.unroute("**/api/proxy/test").catch(() => undefined);
      await product.api("/api/proxy/settings", beforeProxies, "PUT").catch(() => undefined);
      await new Promise<void>((done) => proxyServer.close(() => done()));
    }
  });
});
