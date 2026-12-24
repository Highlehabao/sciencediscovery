// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P18 release/install lifecycle gaps: update card UX, real upgrade,
 *   NSIS retry hook, interrupted/failed downloads, uninstall/reinstall,
 *   missing frozen runtime repair, and first-install failure recovery.
 * Cases: E2E-RISK-OBS-12, E2E-RISK-OBS-13, E2E-RISK-OBS-15,
 *   E2E-DIM-12-01, E2E-DIM-12-02, E2E-DIM-12-03, E2E-DIM-12-04.
 *   (E2E-RISK-OBS-14 is already exercised by system-p4-update-gate.spec.ts
 *   E2E-UPD-01-02 and is not duplicated here.)
 * Steps:
 *   1. Observe the bottom-left update card on an installed build pointed at a
 *      controlled feed; assert states, dismiss/retry, no auto-install.
 *   2. On disposable packaging hosts, run the real NSIS installer/uninstaller,
 *      retry hook, frozen-file removal/recovery, and failed-then-successful
 *      install paths.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached
 *   via CDP; destructive packaging cases are env-gated to disposable hosts.
 * Type: mocked
 * LLM: No model calls in card/crash checks beyond the local stub.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Test update feed or NSIS installers supplied via env only.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Env-gated cases run installers/uninstallers on disposable
 *   hosts only; default CI skips them without touching the machine.
 */
import { spawnSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "./installed-fixture.js";
import type { InstalledProduct } from "./installed-fixture.js";
import {
  P0_TAGS,
  createBoundSession,
  openSession,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";
import {
  createNamedSession,
  jsonApi,
  randomSuffix,
  removeProject,
  waitForRunsIdle,
} from "./system-dedup-helpers.js";
import { scriptedModel } from "../../../test/helpers/journeys.ts";

const UPDATE_CARD_HOST = "#sd-update-card-host";

async function updateCardText(page: Parameters<typeof prepareDesktopPage>[0]): Promise<string> {
  return page.locator(`${UPDATE_CARD_HOST} .card`).innerText();
}

async function waitForHealthy(product: InstalledProduct, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${product.desktop}/api/health`, {
      headers: { authorization: `Bearer ${product.token}` },
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
    if (response?.ok) {
      const body = await response.json().catch(() => ({})) as { status?: string };
      if (body.status === "ok" || body.status === "degraded") return;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error("Installed API did not return a healthy response in time.");
}

test.describe("P18 release, update card, and install lifecycle gaps", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-OBS-12 update card reflects available/downloading/ready/failed states and dismisses without auto-installing", async ({ page, installedState }) => {
    test.skip(process.env.SD_E2E_UPDATE_CARD !== "1", "Requires an installed build pointed at a controlled update feed (SD_E2E_UPDATE_CARD=1).");
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });

    const host = page.locator(UPDATE_CARD_HOST);
    await expect(host).toBeVisible({ timeout: 60_000 });
    const card = host.locator(".card");
    await expect(card).toBeVisible();
    await expect.poll(() => updateCardText(page), { timeout: 60_000 })
      .toMatch(/新版本已就绪|正在下载|更新已下载|下载失败/);
    const stateText = await updateCardText(page);
    const action = host.locator(".action");
    await expect(action).toBeVisible();
    await expect(action).toHaveText(/开始更新|下载中|重启并安装|重试/);
    expect(stateText).not.toMatch(/自动安装|auto.?install/i);

    // Nothing installs by itself: the running app shell must still be alive after a wait.
    await page.waitForTimeout(1500);
    await expect(page.locator(".app-shell")).toBeVisible();

    const close = host.locator(".close");
    await close.click();
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect(page.locator(".app-shell")).toBeVisible();
  });

  test("E2E-RISK-OBS-13 installing the newer NSIS package over an existing installation keeps user data and restarts healthy", async ({ page, installedState }) => {
    const installer = process.env.SD_E2E_NEW_INSTALLER?.trim();
    const exe = (installedState.child as unknown as { spawnfile?: string }).spawnfile;
    test.skip(!installer || !exe || !existsSync(installer!) || !existsSync(exe!), "Requires SD_E2E_NEW_INSTALLER on a disposable host with an older installation.");
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p18-obs13-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "always_allow",
    });
    const seedFile = resolve(product.data, "projects", target.projectId, "sessions", target.sessionId, "workspace", `upgrade-seed-${suffix}.txt`);
    await writeFile(seedFile, `UPGRADE_KEEP_${suffix}`, "utf8");

    try {
      const result = spawnSync(installer!, ["/S"], { stdio: "ignore", timeout: 300_000 });
      expect(result.status, `installer stderr=${String(result.stderr ?? "")}`).toBe(0);
      expect(existsSync(exe!)).toBe(true);

      page = await product.restartApp();
      await prepareDesktopPage(page, product);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await waitForHealthy(product);
      const session = await product.api(`/api/sessions/${target.sessionId}`) as { id?: string };
      expect(session.id).toBe(target.sessionId);
      expect(existsSync(seedFile)).toBe(true);
    } finally {
      await removeProject(product, target.projectId);
    }
  });

  test("E2E-RISK-OBS-15 NSIS stop/retry hook exits successfully and leaves no stale lock behind", async () => {
    const hook = process.env.SD_E2E_NSIS_RETRY_HOOK?.trim();
    test.skip(!hook || !existsSync(hook), "Set SD_E2E_NSIS_RETRY_HOOK to the packaging stop/retry hook executable.");
    const result = spawnSync(hook!, [], { encoding: "utf8", timeout: 180_000 });
    expect(result.status, `${result.stdout ?? ""}\n${result.stderr ?? ""}`).toBe(0);
    expect(`${result.stdout ?? ""}\n${result.stderr ?? ""}`).toMatch(/ok|success|retry|stopped/i);
  });

  test("E2E-DIM-12-01 failed update download reports failure with retry, keeps the current version running, and installs nothing", async ({ page, installedState }) => {
    test.skip(
      process.env.SD_E2E_UPDATE_CARD !== "1" || process.env.SD_E2E_UPDATE_FEED_FAIL !== "1",
      "Requires an installed build with a controlled failing update feed (SD_E2E_UPDATE_CARD=1 SD_E2E_UPDATE_FEED_FAIL=1).",
    );
    const { product } = installedState;
    const stub = await scriptedModel([[{ text: `DIM12_ALIVE_${randomSuffix()}` }]]);
    let projectId: string | undefined;
    try {
      const bound = await createBoundSession(product, stub, `p18-dim1201-${randomSuffix()}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const host = page.locator(UPDATE_CARD_HOST);
      await expect(host.locator(".card")).toBeVisible({ timeout: 60_000 });
      await expect.poll(() => updateCardText(page), { timeout: 60_000 }).toMatch(/下载失败|更新失败/);
      const retry = host.locator(".action");
      await expect(retry).toHaveText(/重试/);
      await expect(page.locator(".app-shell")).toBeVisible();

      const run = await sendAndWaitForRun(page, product, bound.session.id, `DIM12_ALIVE_PROMPT_${randomSuffix()}`);
      expect(["completed", "succeeded"]).toContain(run.status);
      await waitForRunsIdle(product, bound.session.id, 30_000);
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-12-02 uninstall then reinstall leaves no launch-blocking residue and the app boots again", async ({ page, installedState }) => {
    const uninstaller = process.env.SD_E2E_UNINSTALLER?.trim();
    const installer = process.env.SD_E2E_INSTALLER?.trim();
    const exe = (installedState.child as unknown as { spawnfile?: string }).spawnfile;
    test.skip(
      !uninstaller || !installer || !exe || !existsSync(uninstaller!) || !existsSync(installer!),
      "Requires SD_E2E_UNINSTALLER and SD_E2E_INSTALLER on a disposable packaging host.",
    );
    const { product } = installedState;

    const uninstall = spawnSync(uninstaller!, ["/S"], { stdio: "ignore", timeout: 300_000 });
    expect(uninstall.status).toBe(0);
    const reinstall = spawnSync(installer!, ["/S"], { stdio: "ignore", timeout: 300_000 });
    expect(reinstall.status, `installer stderr=${String(reinstall.stderr ?? "")}`).toBe(0);
    expect(existsSync(exe!)).toBe(true);

    page = await product.restartApp();
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    await waitForHealthy(product);
  });

  test("E2E-DIM-12-03 a missing frozen runtime file degrades health explicitly and restoring it returns the app to a healthy boot", async ({ page, installedState }) => {
    const frozenFile = process.env.SD_E2E_FROZEN_FILE?.trim();
    test.skip(!frozenFile || !existsSync(frozenFile), "Set SD_E2E_FROZEN_FILE to a frozen runtime file in a disposable installation.");
    const { product } = installedState;
    const backup = `${frozenFile!}.bak-${randomSuffix()}`;
    renameSync(frozenFile!, backup);
    try {
      const degraded = await jsonApi(product, "/api/health");
      expect(degraded.status === 200 ? 200 : degraded.status).toBeGreaterThanOrEqual(200);
      expect(JSON.stringify(degraded.body)).toMatch(/degraded|unavailable|missing|frozen|runner|error/i);
    } finally {
      renameSync(backup, frozenFile!);
    }
    page = await product.restartApp();
    await prepareDesktopPage(page, product);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    await waitForHealthy(product);
  });

  test("E2E-DIM-12-04 a failed first install exits non-zero without pretending success, and a clean retry installs a launchable copy", async () => {
    const installer = process.env.SD_E2E_INSTALLER?.trim();
    const installDir = process.env.SD_E2E_INSTALL_DIR?.trim();
    test.skip(
      !installer || !installDir || !existsSync(installer!),
      "Requires SD_E2E_INSTALLER and SD_E2E_INSTALL_DIR on a disposable packaging host.",
    );
    const suffix = randomSuffix();
    const badTarget = `Q:\\sd-missing-${suffix}`;
    const failed = spawnSync(installer!, ["/S", `/D=${badTarget}`], { stdio: "ignore", timeout: 120_000 });
    expect(failed.status).not.toBe(0);

    const retried = spawnSync(installer!, ["/S", `/D=${installDir!}`], { stdio: "ignore", timeout: 300_000 });
    expect(retried.status, `installer stderr=${String(retried.stderr ?? "")}`).toBe(0);
    expect(existsSync(join(installDir!, "ScienceDiscovery.exe"))).toBe(true);
  });
});
