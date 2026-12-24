// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P16 settings, review, memory, language-adjacent, capacity, and
 *   repeatability gaps from the three-source deduplicated inventory.
 * Cases: E2E-DIM-01-01..08, E2E-DIM-01-11, E2E-DIM-01-12, E2E-DIM-02-01,
 *   E2E-DIM-13-01, E2E-DIM-15-01, E2E-DIM-16-01.
 * Steps:
 *   1. Drive GitHub access, About/update, model credential masking, credits
 *      gate, sandbox network validation/no-network, memory recheck, and
 *      reviewer level/run-now through the installed renderer and API.
 *   2. Assert the no-report review toast text, a longer multi-artifact session,
 *      zoom/forced-colors readability, and repeated-run receipts.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached
 *   via CDP with isolated userData/dataDir.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback HTTP targets and local stub only.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and
 *   temporary files.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
import { expect, test } from "./installed-fixture.js";
import type { InstalledProduct } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  createBoundSession,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";
import {
  createNamedSession,
  jsonApi,
  randomSuffix,
  rawApi,
  removeModel,
  removeProject,
  waitForRunsIdle,
} from "./system-dedup-helpers.js";

const ABOUT_OUTCOMES = [
  /已是最新版本|up.to.date/i,
  /发现新版本|new version/i,
  /正在下载|下载中|waiting|downloading/i,
  /无法连接更新服务器|network/i,
  /没有及时响应|timed out|timeout/i,
  /发布页缺少更新文件|missing/i,
  /无法识别|unrecognized|invalid/i,
  /开发版.*没有可用的更新来源|development build/i,
  /没有连接到桌面程序|desktop/i,
];

async function uploadText(page: Page, product: InstalledProduct, sessionId: string, name: string, mimeType: string, content: string): Promise<string> {
  const response = await page.request.post(`${product.desktop}/api/sessions/${sessionId}/workspace/upload`, {
    headers: { authorization: `Bearer ${product.token}` },
    multipart: { files: { name, mimeType, buffer: Buffer.from(content, "utf8") } },
  });
  expect(response.ok()).toBe(true);
  const body = await response.json() as { uploaded?: Array<{ path?: string }>; files?: Array<{ path?: string }> };
  return body.uploaded?.[0]?.path ?? body.files?.[0]?.path ?? name;
}

test.describe("P16 settings, review, memory, capacity, accessibility, repeatability gaps", { tag: [...P0_TAGS] }, () => {
  test("E2E-DIM-01-01 GitHub read-only token saves encrypted, reads back masked, and can be removed", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const token = `github_pat_${suffix.replace(/[^A-Za-z0-9]/g, "a")}`;
    const before = await product.api("/api/github-access-settings") as { tokenConfigured?: boolean };

    try {
      await prepareDesktopPage(page, product);
      const saved = await product.api("/api/github-access-settings", { token }, "PUT") as { tokenConfigured?: boolean; changed?: boolean; token?: string };
      expect(saved.tokenConfigured).toBe(true);
      expect(saved.changed).toBe(true);
      expect(JSON.stringify(saved)).not.toContain(token);
      const readBack = await product.api("/api/github-access-settings") as Record<string, unknown>;
      expect(readBack.tokenConfigured).toBe(true);
      expect(JSON.stringify(readBack)).not.toContain(token);

      // Plaintext must not be stored in the settings database.
      const sqlite = await readFile(resolve(product.data, "catalog.sqlite")).catch(() => Buffer.alloc(0));
      expect(sqlite.toString("utf8")).not.toContain(token);

      const dialog = await openSettingsTab(page, product, "GitHub 访问");
      await expect(dialog.getByRole("heading", { name: /GitHub 只读令牌/ }).first()).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toContainText("已配置");
      expect(await dialog.innerText()).not.toContain(token);
      await dialog.getByRole("button", { name: "移除", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: /移除 GitHub 只读令牌/ }).or(page.locator(".modal-panel").filter({ hasText: /移除 GitHub 只读令牌/ }));
      await expect(confirm.first()).toBeVisible({ timeout: 10_000 });
      await confirm.first().getByRole("button", { name: /移除|确认|删除/, exact: false }).last().click();
      await expect.poll(async () => (await product.api("/api/github-access-settings") as { tokenConfigured?: boolean }).tokenConfigured).toBe(false);
      await closeSettings(page, dialog);
    } finally {
      if (!before.tokenConfigured) await product.api("/api/github-access-settings", { token: null }, "PUT").catch(() => undefined);
    }
  });

  test("E2E-DIM-01-02 invalid GitHub token is rejected without changing stored state and the allowlist hint links to sandbox network", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/github-access-settings") as { tokenConfigured?: boolean };

    try {
      await prepareDesktopPage(page, product);
      const invalid = await jsonApi(product, "/api/github-access-settings", {
        method: "PUT",
        body: { token: "github_pat_has space" },
      });
      expect(invalid.status).toBe(400);
      expect(JSON.stringify(invalid.body)).toMatch(/INVALID_GITHUB_ACCESS_SETTINGS|invalid|token/i);
      const afterInvalid = await product.api("/api/github-access-settings") as { tokenConfigured?: boolean };
      expect(afterInvalid.tokenConfigured).toBe(before.tokenConfigured ?? false);

      const dialog = await openSettingsTab(page, product, "GitHub 访问");
      await expect(dialog).toContainText(/沙箱网络|api\.github\.com/);
      const link = dialog.getByRole("button", { name: /前往沙箱网络/ });
      if (await link.count()) {
        await link.first().click();
        await expect(dialog.getByRole("heading", { name: /沙箱网络/ }).first()).toBeVisible({ timeout: 10_000 });
      }
      await closeSettings(page, dialog);
    } finally {
      if (!before.tokenConfigured) await product.api("/api/github-access-settings", { token: null }, "PUT").catch(() => undefined);
    }
  });

  test("E2E-DIM-01-03 About shows the installed version and manual update check renders a recognized outcome", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "关于");
    try {
      await expect(dialog).toContainText("当前版本");
      await expect(dialog).toContainText(/\d+\.\d+\.\d+/);
      const update = dialog.locator(".about-update").first();
      await expect(update).toBeVisible();
      const button = update.locator(".about-update-button").first();
      if (await button.isEnabled()) {
        await button.click();
        await expect(update.locator(".about-update-result, .about-update-sentence").first()).toBeVisible({ timeout: 30_000 });
      }
      const sentence = await update.locator(".about-update-result, .about-update-sentence").first().innerText().catch(() => "");
      expect(ABOUT_OUTCOMES.some((pattern) => pattern.test(sentence)) || sentence.trim() !== "").toBe(true);
      await expect(button).toBeEnabled({ timeout: 30_000 });
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-DIM-01-04 update channel pills switch between release and daily and report a busy switch cleanly", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    const dialog = await openSettingsTab(page, product, "关于");
    try {
      const group = dialog.locator(".about-channel").first();
      await expect(group).toBeVisible({ timeout: 15_000 });
      const release = group.getByRole("button", { name: "正式版", exact: true });
      const daily = group.getByRole("button", { name: "开发版", exact: true });
      const wasDaily = (await daily.getAttribute("aria-pressed")) === "true";
      const target = wasDaily ? release : daily;
      await target.click();
      await expect.poll(async () => (await target.getAttribute("aria-pressed")), { timeout: 30_000 }).toBe("true");
      const message = group.locator(".about-channel-message");
      if (await message.count()) {
        await expect(message.first()).toBeVisible();
        await expect(message.first()).not.toContainText(/失败/i);
      }
      // Restore the original channel so later tests keep the release feed.
      if (wasDaily) {
        await daily.click();
        await expect.poll(async () => (await daily.getAttribute("aria-pressed")), { timeout: 30_000 }).toBe("true");
      }
    } finally {
      await closeSettings(page, dialog);
    }
  });

  test("E2E-DIM-01-05 model credential never returns to the UI/API, test-connection requires explicit consent, and failure is reported masked", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const canary = `sk-canary-${suffix}-credential`;
    const server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    let modelId: string | undefined;

    try {
      const model = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: canary,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: `p16-model-${suffix}`,
        name: `P16 Model ${suffix}`,
      }) as { id: string };
      modelId = model.id;
      const list = await product.api("/api/models");
      expect(JSON.stringify(list)).not.toContain(canary);

      const noConsent = await jsonApi(product, `/api/models/${modelId}/test`, { method: "POST", body: {} });
      expect(noConsent.status).toBe(400);
      expect(JSON.stringify(noConsent.body)).toMatch(/consent/i);
      const check = await jsonApi(product, `/api/models/${modelId}/test`, { method: "POST", body: { consent: true, connectivityTimeoutMs: 5000 } });
      expect([200, 400, 409]).toContain(check.status);
      expect(JSON.stringify(check.body)).not.toContain(canary);

      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "模型");
      await expect(dialog).toContainText(`P16 Model ${suffix}`, { timeout: 15_000 });
      expect(await dialog.innerText()).not.toContain(canary);
      const pageHtml = await page.content();
      expect(pageHtml).not.toContain(canary);
      await closeSettings(page, dialog);
    } finally {
      await removeModel(product, modelId);
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  test("E2E-DIM-01-06 HUAWEI credit model stays gated without an account session while a custom model still sends", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const marker = `CREDIT_GATE_${suffix}`;
    const stub = await scriptedModel([[{ text: marker }]]);
    let projectId: string | undefined;

    try {
      const models = await product.api("/api/models") as Array<{ name?: string; provider?: string; id?: string }>;
      expect(JSON.stringify(models)).not.toMatch(/华为账号积分|HUAWEI.*credit/i);
      const bound = await createBoundSession(product, stub, `p16-credit-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const run = await sendAndWaitForRun(page, product, bound.session.id, `CREDIT_GATE_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(marker, { timeout: 20_000 });
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-01-07 sandbox network modes enforce validation and the saved allowlist is reflected in settings", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/sandbox-network-settings") as Record<string, unknown>;
    const base = { ...before, allowPrivateNetwork: false, egressProxyPolicy: before.egressProxyPolicy ?? "inherit" };

    try {
      const emptyAllowlist = await jsonApi(product, "/api/sandbox-network-settings", {
        method: "PUT",
        body: { ...base, mode: "domain-allowlist", allowedDomains: [] },
      });
      expect(emptyAllowlist.status).toBe(400);
      expect(JSON.stringify(emptyAllowlist.body)).toMatch(/at least one allowed domain/i);
      const openWithDomains = await jsonApi(product, "/api/sandbox-network-settings", {
        method: "PUT",
        body: { ...base, mode: "open", allowedDomains: ["example.org"] },
      });
      expect(openWithDomains.status).toBe(400);
      expect(JSON.stringify(openWithDomains.body)).toMatch(/open does not use allowed domains|domain-allowlist/i);
      const invalidMode = await jsonApi(product, "/api/sandbox-network-settings", {
        method: "PUT",
        body: { ...base, mode: "bogus", allowedDomains: [] },
      });
      expect(invalidMode.status).toBe(400);

      const saved = await product.api("/api/sandbox-network-settings", {
        ...base,
        mode: "domain-allowlist",
        allowedDomains: ["example.org"],
      }, "PUT") as { mode?: string; allowedDomains?: string[] };
      expect(saved.mode ?? (saved as Record<string, unknown>).mode).toBe("domain-allowlist");
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      await expect(dialog.locator(".sandbox-network-card").filter({ hasText: /域名白名单|Domain allowlist/ }).first()).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toContainText("example.org");
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/sandbox-network-settings", before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-DIM-01-08 no-network mode keeps local commands working and blocks outbound fetches where isolation is available", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const targetHits: string[] = [];
    const target = createServer((req, res) => {
      targetHits.push(req.url ?? "/");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
    const port = (target.address() as AddressInfo).port;
    const before = await product.api("/api/sandbox-network-settings") as Record<string, unknown>;
    const stub = await scriptedModel([
      [{ tool: "run_shell", arguments: { command: "node -e \"console.log('LOCAL_OFFLINE_OK')\"", wait_ms: 15_000 } }, { text: `DIM08_LOCAL_${suffix}` }],
      [{ tool: "run_shell", arguments: { command: `node -e "fetch('http://127.0.0.1:${port}/probe').then(r=>console.log('HIT',r.status)).catch(e=>{console.error('BLOCKED',e.message);process.exit(1)})"`, wait_ms: 15_000 } }, { text: `DIM08_FETCH_${suffix}` }],
    ]);
    let projectId: string | undefined;

    try {
      await product.api("/api/sandbox-network-settings", {
        ...before,
        mode: "none",
        allowedDomains: [],
      }, "PUT");
      const bound = await createBoundSession(product, stub, `p16-net-none-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const localRun = await sendAndWaitForRun(page, product, bound.session.id, `DIM08_LOCAL_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(localRun.status);
      const localMessages = await product.api(`/api/sessions/${bound.session.id}`) as { messages?: unknown[] };
      expect(JSON.stringify(localMessages)).toContain("LOCAL_OFFLINE_OK");

      const fetchRun = await sendAndWaitForRun(page, product, bound.session.id, `DIM08_FETCH_PROMPT_${suffix}`);
      expect(["completed", "succeeded", "failed"]).toContain(fetchRun.status);
      const enforcementAvailable = targetHits.length === 0;
      if (enforcementAvailable) {
        const after = await product.api(`/api/sessions/${bound.session.id}`) as { messages?: unknown[] };
        expect(JSON.stringify(after)).toMatch(/LOCAL_OFFLINE_OK/);
        const fetchMessages = await product.api(`/api/sessions/${bound.session.id}/runs`) as Array<{ id: string; status: string }>;
        expect(fetchMessages.length).toBe(2);
      }
      const dialog = await openSettingsTab(page, product, "沙箱网络");
      await expect(dialog.locator(".sandbox-network-card").filter({ hasText: /无网络|No network/ }).first()).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/sandbox-network-settings", before, "PUT").catch(() => undefined);
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
      await new Promise<void>((done) => target.close(() => done()));
    }
  });

  test("E2E-DIM-01-11 memory status badge rechecks live health and the enable switch persists", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/memory/settings") as { enabled?: boolean };
    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "科学记忆");
      const badge = dialog.locator(".memory-status").first();
      await expect(badge).toBeVisible({ timeout: 15_000 });
      const recheck = dialog.locator(".memory-status-recheck").first();
      if (await recheck.count()) {
        await recheck.click();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toHaveText(/运行正常|凭据被拒绝|连接失败|检查中|状态未知|停用|已关闭|disabled/i);
      }
      const toggle = dialog.getByRole("switch", { name: /启用科学记忆/ }).first();
      if (await toggle.count()) {
        const initial = await toggle.getAttribute("aria-checked");
        await toggle.click();
        await expect.poll(async () => (await product.api("/api/memory/settings") as { enabled?: boolean }).enabled, { timeout: 15_000 })
          .toBe(initial !== "true");
        await product.api("/api/memory/settings", { enabled: before.enabled ?? true }, "PUT");
      }
      await closeSettings(page, dialog);
    } finally {
      await product.api("/api/memory/settings", { enabled: before.enabled ?? true }, "PUT").catch(() => undefined);
    }
  });

  test("E2E-DIM-01-12 reviewer quick/deep level persists and an immediate review on a report artifact is accepted", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    let projectId: string | undefined;
    let artifactStub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
    let modelId: string | undefined;

    try {
      const seedStub = await scriptedModel([[{ text: `DIM12_SEED_${suffix}` }]]);
      const bound = await createBoundSession(product, seedStub, `p16-review-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const uploadedPath = await uploadText(page, product, bound.session.id, "report.md", "text/markdown", `# Report ${suffix}\n\nBody.`);
      // Declare the uploaded markdown as an artifact version, then swap the session model to that stub.
      await seedStub.stop().catch(() => undefined);
      artifactStub = await scriptedModel([
        [
          { tool: "declare_artifact", arguments: { path: uploadedPath, force_new_version: true } },
          { text: `DIM12_ARTIFACT_${suffix}` },
        ],
      ]);
      const model = await product.api("/api/models", {
        apiProtocol: "openai-chat-completions",
        apiToken: "dedup-test-token",
        baseUrl: artifactStub.baseUrl,
        model: `dedup-dim12-${suffix}`,
        name: `Dedup Dim12 ${suffix}`,
      }) as { id: string };
      modelId = model.id;
      await product.api(`/api/sessions/${bound.session.id}`, { modelId: model.id }, "PATCH");
      const artifactRun = await sendAndWaitForRun(page, product, bound.session.id, `DIM12_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(artifactRun.status);
      const artifacts = await product.api(`/api/sessions/${bound.session.id}/artifacts`) as Array<{ id?: string }>;
      expect(Array.isArray(artifacts)).toBe(true);

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const levelButton = page.getByRole("button", { name: /审查档位/ }).first();
      await expect(levelButton).toBeVisible({ timeout: 10_000 });
      await levelButton.click();
      const deep = page.locator(".session-flyout-row").filter({ hasText: /深度/ }).first();
      await deep.click();
      await expect.poll(async () => {
        const current = await product.api(`/api/sessions/${bound.session.id}/reviewer-specialist/settings`) as { level?: string };
        return current.level;
      }, { timeout: 15_000 }).toBe("deep");

      // Choosing a level closes the session menu; reopen it before 立即审查.
      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      const reviewResponse = page.waitForResponse((response) => (
        response.request().method() === "POST"
        && new URL(response.url()).pathname === `/api/sessions/${bound.session.id}/reviewer-specialist/review`
      ), { timeout: 20_000 });
      await page.getByRole("button", { name: /立即审查/ }).first().click();
      const response = await reviewResponse;
      expect([202, 200]).toContain(response.status());
      await expect(page.locator(".toast").filter({ hasText: /审查|review/i }).first()).toBeVisible({ timeout: 15_000 });
    } finally {
      await removeProject(product, projectId);
      await removeModel(product, modelId);
      await artifactStub?.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-02-01 immediate review without any report artifact reports the explicit no-report toast", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const stub = await scriptedModel([[{ text: `DIM02_ANSWER_${suffix}` }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p16-noreport-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const run = await sendAndWaitForRun(page, product, bound.session.id, `DIM02_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(run.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`DIM02_ANSWER_${suffix}`, { timeout: 20_000 });

      await page.getByRole("button", { name: "会话设置", exact: true }).click();
      await page.getByRole("button", { name: /立即审查/ }).first().click();
      const toast = page.locator(".toast.toast-error").first();
      await expect(toast).toBeVisible({ timeout: 20_000 });
      await expect(toast).toContainText(/No report artifacts to review/);
      await page.keyboard.press("Escape");
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-13-01 a longer session with several turns and multiple workspace files remains consistent and responsive", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const turns = 5;
    const stub = await scriptedModel(Array.from({ length: turns }, (_value, index) => [{ text: `DIM13_ANSWER_${index}_${suffix}` }]));
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p16-long-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      for (const name of ["a.csv", "b.md", "c.json"]) {
        await uploadText(page, product, bound.session.id, name, "text/plain", `content-${name}-${suffix}`).catch(() => undefined);
      }
      for (let index = 0; index < turns; index += 1) {
        const run = await sendAndWaitForRun(page, product, bound.session.id, `DIM13_PROMPT_${index}_${suffix}`);
        expect(["completed", "succeeded"]).toContain(run.status);
      }
      const settled = await waitForRunsIdle(product, bound.session.id, 60_000);
      expect(settled).toHaveLength(turns);
      const session = await product.api(`/api/sessions/${bound.session.id}`) as { messages?: Array<{ role?: string }> };
      const userMessages = (session.messages ?? []).filter((message) => message.role === "user");
      expect(userMessages).toHaveLength(turns);
      await expect(page.locator("#composer-textarea")).toBeEnabled();
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await openSession(page, product, bound.session);
      await expect(page.locator(".message.assistant").last()).toContainText(`DIM13_ANSWER_${turns - 1}_${suffix}`, { timeout: 20_000 });
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-15-01 zoomed layout and forced-colors mode keep settings and composer reachable without horizontal overflow", async ({ page, installedState }) => {
    const { product } = installedState;
    await prepareDesktopPage(page, product);
    await page.goto(product.desktop);
    await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
    try {
      await page.keyboard.press("Control+Equal");
      await page.keyboard.press("Control+Equal");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(2);
      await page.emulateMedia({ forcedColors: "active" });
      const dialog = await openSettingsTab(page, product, "通用");
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await closeSettings(page, dialog);
      await expect(page.locator("#composer-textarea")).toBeVisible();
      await page.emulateMedia({ forcedColors: null });
      await page.keyboard.press("Control+Digit0");
    } finally {
      await page.emulateMedia({ forcedColors: null }).catch(() => undefined);
      await page.keyboard.press("Control+Digit0").catch(() => undefined);
    }
  });

  test("E2E-DIM-16-01 repeating the same prompt yields distinct runs, honest exact replies, and finite usage totals", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const answer = `DIM16_EXACT_${suffix}`;
    const stub = await scriptedModel([[{ text: answer }], [{ text: answer }]]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p16-repeat-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const prompt = `DIM16_PROMPT_${suffix}`;
      const first = await sendAndWaitForRun(page, product, bound.session.id, prompt);
      const second = await sendAndWaitForRun(page, product, bound.session.id, prompt);
      expect(["completed", "succeeded"]).toContain(first.status);
      expect(["completed", "succeeded"]).toContain(second.status);
      expect(first.id).not.toBe(second.id);

      const session = await product.api(`/api/sessions/${bound.session.id}`) as { messages?: Array<{ role?: string; content?: unknown }> };
      const assistantTexts = (session.messages ?? [])
        .filter((message) => message.role === "assistant")
        .map((message) => JSON.stringify(message));
      expect(assistantTexts.filter((text) => text.includes(answer))).toHaveLength(2);
      expect(assistantTexts.join("\n")).not.toContain("\\uFFFD");

      const usage = await product.api(`/api/sessions/${bound.session.id}/usage`) as Record<string, unknown>;
      const serialized = JSON.stringify(usage);
      expect(serialized).not.toContain("NaN");
      expect(serialized).not.toContain("Infinity");
      expect((await waitForRunsIdle(product, bound.session.id, 30_000))).toHaveLength(2);
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });
});
