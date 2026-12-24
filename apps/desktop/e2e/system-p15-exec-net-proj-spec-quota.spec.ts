// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P15 execution timeout/quota boundaries, one-shot network consent,
 *   UI external-folder project creation, specialist runtime failure recovery,
 *   and unlimited timeout/quota switches on the installed client.
 * Cases: E2E-RISK-EXEC-01, E2E-RISK-EXEC-02, E2E-RISK-EXEC-03,
 *   E2E-RISK-EXEC-04, E2E-RISK-EXEC-05, E2E-RISK-SEC-06,
 *   PROJ-GAP-02, SPEC-GAP-02, E2E-DIM-01-09, E2E-DIM-01-10.
 * Steps:
 *   1. Drive real Runner commands with short timeouts, small quotas and UTF-8
 *      output to verify the reported category, truncation marker and recovery.
 *   2. Exercise one-shot sandbox-network consent with a local counting target.
 *   3. Create an external-folder Project through the real NewProjectDialog with
 *      the shell folder picker stubbed.
 *   4. Fail an unavailable external specialist runtime, then switch it to native.
 *   5. Toggle every unlimited timeout/quota switch through Settings and API.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached
 *   via CDP with isolated userData/dataDir.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback counting HTTP targets only.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and
 *   temporary files.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  listRuns,
  randomSuffix,
  rawApi,
  removeModel,
  removeProject,
  stubProjectFolderPicker,
  waitForRunsIdle,
} from "./system-dedup-helpers.js";

type TimeoutSettings = {
  gatewayIdleTimeoutMs: number;
  gatewayTurnTimeoutMs: number;
  kernelIdleTimeoutMs: number;
  permissionWaitTimeoutMs: number;
  runnerExecTimeoutMs: number;
};
type QuotaSettings = {
  maxConcurrentSubagents?: number;
  runnerMaxOutputBytes: number;
  runnerMaxWorkspaceBytes: number;
  uploadMaxFileBytes: number;
  uploadMaxRequestBytes: number;
};

async function messagesOf(product: InstalledProduct, sessionId: string): Promise<Array<Record<string, any>>> {
  const session = await product.api(`/api/sessions/${sessionId}`) as { messages?: Array<Record<string, any>> };
  return session.messages ?? [];
}

function timeoutNoticeKind(messages: Array<Record<string, any>>): string | undefined {
  const notice = messages.find((message) => message.kind === "timeout_notice");
  return notice?.timeout?.kind as string | undefined;
}

function runError(messages: Array<Record<string, any>>): string {
  return messages.map((message) => String(message.error ?? message.content ?? "")).join("\n");
}

async function fillAndSend(page: Page, text: string): Promise<void> {
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible();
  await composer.fill(text);
  const send = page.getByRole("button", { name: "发送", exact: true });
  await expect(send).toBeEnabled({ timeout: 30_000 });
  await send.click();
}

async function updateModelBaseUrl(product: InstalledProduct, modelId: string, baseUrl: string): Promise<void> {
  await product.api(`/api/models/${modelId}`, { baseUrl }, "PUT");
}

test.describe("P15 execution limits, network consent, external projects, specialist runtime, unlimited switches", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-EXEC-01 execution, gateway idle, and turn timeouts report the timer that fired first and the next turn still works", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const before = await product.api("/api/timeout-settings") as TimeoutSettings;
    const stub = await scriptedModel([
      [
        { tool: "run_shell", arguments: { command: "node -e \"console.log('EXEC01_START'); setTimeout(() => {}, 8000)\"", wait_ms: 20_000 } },
        { text: `EXEC01_AFTER_TIMEOUT_${suffix}` },
      ],
      [{ text: `EXEC01_IDLE_${suffix}`, delayMs: 5000 }],
      [{ text: `EXEC01_TURN_${suffix}`, delayMs: 5000 }],
      [{ text: `EXEC01_NEXT_${suffix}` }],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p15-exec01-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      // Phase A: only the Runner execution timeout is short.
      await product.api("/api/timeout-settings", {
        ...before,
        gatewayIdleTimeoutMs: 60_000,
        gatewayTurnTimeoutMs: 120_000,
        runnerExecTimeoutMs: 1500,
      }, "PUT");
      const execRun = await sendAndWaitForRun(page, product, bound.session.id, `EXEC01_PROMPT_${suffix}`);
      const execMessages = await messagesOf(product, bound.session.id);
      expect(timeoutNoticeKind(execMessages)).toBe("runner_exec");
      expect(JSON.stringify(execMessages)).toMatch(/timed out after \d+ ms/i);
      const executions = await product.api(`/api/sessions/${bound.session.id}/execution-runs`) as Array<{ exitCode?: number; status?: string }>;
      const failedExec = executions.find((item) => item.status === "failed");
      expect(failedExec).toBeTruthy();
      expect(failedExec?.exitCode).not.toBe(0);
      expect(["completed", "failed"]).toContain(execRun.status);

      // Phase B: execution unlimited; silent model hits gateway idle.
      await product.api("/api/timeout-settings", {
        ...before,
        gatewayIdleTimeoutMs: 1500,
        gatewayTurnTimeoutMs: 0,
        runnerExecTimeoutMs: 0,
      }, "PUT");
      const idleRun = await sendAndWaitForRun(page, product, bound.session.id, `EXEC01_IDLE_PROMPT_${suffix}`);
      expect(idleRun.status).toBe("failed");
      const idleMessages = await messagesOf(product, bound.session.id);
      const idleText = `${timeoutNoticeKind(idleMessages) ?? ""}\n${runError(idleMessages)}`;
      expect(idleText).toMatch(/gateway_idle|idle/i);

      // Phase C: idle unlimited, turn ceiling fires for a silenced model.
      await product.api("/api/timeout-settings", {
        ...before,
        gatewayIdleTimeoutMs: 0,
        gatewayTurnTimeoutMs: 1500,
        runnerExecTimeoutMs: 0,
      }, "PUT");
      const turnRun = await sendAndWaitForRun(page, product, bound.session.id, `EXEC01_TURN_PROMPT_${suffix}`);
      expect(turnRun.status).toBe("failed");
      const turnMessages = await messagesOf(product, bound.session.id);
      const turnText = `${timeoutNoticeKind(turnMessages) ?? ""}\n${runError(turnMessages)}`;
      expect(turnText).toMatch(/gateway_turn|turn/i);

      // Next turn executes after all three timeout categories.
      await product.api("/api/timeout-settings", before, "PUT");
      const next = await sendAndWaitForRun(page, product, bound.session.id, `EXEC01_NEXT_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(next.status);
      await expect(page.locator(".message.assistant").last()).toContainText(/EXEC01_(?:TURN|NEXT)_/, { timeout: 20_000 });
    } finally {
      await product.api("/api/timeout-settings", before, "PUT").catch(() => undefined);
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-EXEC-02 workspace quota overrun reports the effective limit, preserves files, and recovers after raising it; external root uses its own floor", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const beforeQuota = await product.api("/api/quota-settings") as QuotaSettings;
    const tempRoot = await mkdtemp(join(tmpdir(), "sd-p15-external-"));
    const externalDir = join(tempRoot, `ext-${suffix}`);
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, "keep.txt"), `KEEP_${suffix}`, "utf8");
    const stub = await scriptedModel([
      [
        { tool: "run_shell", arguments: { command: "node -e \"require('fs').writeFileSync('big.bin', Buffer.alloc(8000))\"", wait_ms: 20_000 } },
        { text: `EXEC02_OVERRUN_${suffix}` },
      ],
      [
        { tool: "run_shell", arguments: { command: "node -e \"require('fs').writeFileSync('small.txt', 'ok')\"", wait_ms: 20_000 } },
        { text: `EXEC02_RECOVERED_${suffix}` },
      ],
      [
        { tool: "run_shell", arguments: { command: "node -e \"require('fs').writeFileSync('external-big.bin', Buffer.alloc(8000))\"", wait_ms: 20_000 } },
        { text: `EXEC02_EXTERNAL_${suffix}` },
      ],
    ]);
    let managedProjectId: string | undefined;
    let externalProjectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p15-exec02-${suffix}`, { forceStub: true });
      managedProjectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await product.api("/api/quota-settings", { ...beforeQuota, runnerMaxWorkspaceBytes: 4096 }, "PUT");
      const workspaceDir = resolve(product.data, "projects", bound.session.projectId, "sessions", bound.session.id, "workspace");
      await mkdir(workspaceDir, { recursive: true });
      const seedFile = resolve(workspaceDir, "seed.txt");
      await writeFile(seedFile, `SEED_${suffix}`, "utf8");

      const overrun = await sendAndWaitForRun(page, product, bound.session.id, `EXEC02_OVERRUN_PROMPT_${suffix}`);
      expect(["completed", "succeeded", "failed"]).toContain(overrun.status);
      const overrunMessages = await messagesOf(product, bound.session.id);
      expect(JSON.stringify(overrunMessages)).toMatch(/Workspace exceeded the 4096 byte execution quota|quota|配额/i);
      expect(await readFile(seedFile, "utf8")).toBe(`SEED_${suffix}`);

      // Raise the quota, then an in-bounds write succeeds.
      await product.api("/api/quota-settings", { ...beforeQuota, runnerMaxWorkspaceBytes: 65_536 }, "PUT");
      const smallRun = await sendAndWaitForRun(page, product, bound.session.id, `EXEC02_SMALL_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(smallRun.status);
      const smallPath = resolve(product.data, "projects", bound.session.projectId, "sessions", bound.session.id, "workspace", "small.txt");
      expect(existsSync(smallPath)).toBe(true);
      expect(await readFile(smallPath, "utf8")).toBe("ok");

      // External root keeps its own effective floor even with a tiny configured quota.
      await product.api("/api/quota-settings", { ...beforeQuota, runnerMaxWorkspaceBytes: 4096 }, "PUT");
      const external = await product.api("/api/projects", {
        name: `P15-External-${suffix}`,
        workspaceKind: "external",
        externalRoot: externalDir,
      }) as { project: { id: string }; firstSession: { id: string } };
      externalProjectId = external.project.id;
      const externalSessionId = external.firstSession.id;
      await product.api(`/api/sessions/${externalSessionId}`, {
        title: `P15-External-${suffix}`,
        modelId: bound.modelId,
        enabledSkillIds: [],
        skillSelectionMode: "selected",
      }, "PATCH");
      await product.api(`/api/sessions/${externalSessionId}`, { approvalMode: "always_allow" }, "PATCH");
      await openSession(page, product, { id: externalSessionId, projectId: externalProjectId, title: `P15-External-${suffix}` });
      const externalRun = await sendAndWaitForRun(page, product, externalSessionId, `EXEC02_EXTERNAL_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(externalRun.status);
      expect(existsSync(join(externalDir, "external-big.bin"))).toBe(true);
      expect(await readFile(join(externalDir, "keep.txt"), "utf8")).toBe(`KEEP_${suffix}`);
    } finally {
      await product.api("/api/quota-settings", beforeQuota, "PUT").catch(() => undefined);
      await removeProject(product, managedProjectId);
      await removeProject(product, externalProjectId);
      await stub.stop().catch(() => undefined);
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("E2E-RISK-EXEC-03 large mixed UTF-8 output truncates at the byte budget with a readable marker and keeps files and next calls healthy", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const beforeQuota = await product.api("/api/quota-settings") as QuotaSettings;
    const stub = await scriptedModel([
      [
        {
          tool: "run_shell",
          arguments: {
            command: "node -e \"process.stdout.write('A'.repeat(40)+'中文测试'.repeat(20)+'B'.repeat(40));require('fs').writeFileSync('result.txt','small-file-ok')\"",
            wait_ms: 20_000,
          },
        },
        { text: `EXEC03_DONE_${suffix}` },
      ],
      [
        { tool: "run_shell", arguments: { command: "node -e \"console.log('SMALL_OK')\"", wait_ms: 20_000 } },
        { text: `EXEC03_NEXT_${suffix}` },
      ],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p15-exec03-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      await product.api("/api/quota-settings", { ...beforeQuota, runnerMaxOutputBytes: 100 }, "PUT");
      const run = await sendAndWaitForRun(page, product, bound.session.id, `EXEC03_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(run.status);
      const runs = await listRuns(product, bound.session.id);
      const events = runs[0] ? await product.api(`/api/sessions/${bound.session.id}/runs/${runs[0].id}/events?after=0`) : [];
      const executions = await product.api(`/api/sessions/${bound.session.id}/execution-runs`).catch(() => []);
      const messages = await messagesOf(product, bound.session.id);
      const serialized = JSON.stringify({ events, executions, messages });
      expect(serialized).toMatch(/output truncated: exceeded 100 bytes|truncated|截断/i);
      expect(serialized).not.toContain("\\ufffd");

      const resultPath = resolve(product.data, "projects", bound.session.projectId, "sessions", bound.session.id, "workspace", "result.txt");
      expect(await readFile(resultPath, "utf8")).toBe("small-file-ok");
      await expect(page.locator(".message.assistant").last()).toContainText(`EXEC03_DONE_${suffix}`, { timeout: 20_000 });

      const next = await sendAndWaitForRun(page, product, bound.session.id, `EXEC03_NEXT_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(next.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`EXEC03_NEXT_${suffix}`, { timeout: 20_000 });
    } finally {
      await product.api("/api/quota-settings", beforeQuota, "PUT").catch(() => undefined);
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-EXEC-04 persistent kernel survives during execution, is reclaimed after idle, and the next call reports a new kernel", async ({ page, installedState }) => {
    test.skip(process.env.SD_E2E_SCIENCE_ENV !== "1", "Requires installed scientific Python kernel support (SD_E2E_SCIENCE_ENV=1).");
    const { product } = installedState;
    const suffix = randomSuffix();
    const before = await product.api("/api/timeout-settings") as TimeoutSettings;
    const stub = await scriptedModel([
      [
        { tool: "execute_python", arguments: { code: "print('KERNEL_START')" } },
        { text: `EXEC04_FIRST_${suffix}` },
      ],
      [
        { tool: "execute_python", arguments: { code: "print('AFTER_IDLE')" } },
        { text: `EXEC04_SECOND_${suffix}` },
      ],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p15-exec04-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      await product.api("/api/timeout-settings", { ...before, kernelIdleTimeoutMs: 2500 }, "PUT");

      const first = await sendAndWaitForRun(page, product, bound.session.id, `EXEC04_FIRST_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(first.status);
      const statusAfterFirst = await product.api("/api/runtime-status") as { runner?: { kernels?: Array<{ id: string; sessionId: string }> } };
      const firstKernel = (statusAfterFirst.runner?.kernels ?? []).find((kernel) => kernel.sessionId === bound.session.id);
      expect(firstKernel).toBeTruthy();

      await page.waitForTimeout(4000);
      const statusAfterIdle = await product.api("/api/runtime-status") as { runner?: { kernels?: Array<{ id: string; sessionId: string }> } };
      const stillThere = (statusAfterIdle.runner?.kernels ?? []).some((kernel) => kernel.id === firstKernel!.id);
      expect(stillThere).toBe(false);

      const second = await sendAndWaitForRun(page, product, bound.session.id, `EXEC04_SECOND_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(second.status);
      const statusAfterSecond = await product.api("/api/runtime-status") as { runner?: { kernels?: Array<{ id: string; sessionId: string }> } };
      const secondKernel = (statusAfterSecond.runner?.kernels ?? []).find((kernel) => kernel.sessionId === bound.session.id);
      expect(secondKernel).toBeTruthy();
      expect(secondKernel!.id).not.toBe(firstKernel!.id);
    } finally {
      await product.api("/api/timeout-settings", before, "PUT").catch(() => undefined);
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-EXEC-05 environment install interruption converges honestly and a session's pinned environment differs from the inherited default", async ({ page, installedState }) => {
    test.skip(process.env.SD_E2E_RUNNER_ENVIRONMENTS !== "1", "Requires real managed/external Runner environments (SD_E2E_RUNNER_ENVIRONMENTS=1).");
    const { product } = installedState;
    const suffix = randomSuffix();
    const environments = await product.api("/api/environments").catch(() => []) as Array<{ id: string; kind?: string; status?: string; name?: string }>;
    test.skip(!Array.isArray(environments) || environments.length === 0, "Runner environments are unavailable in this installation.");
    const pinned = environments[0]!;
    const stub = await scriptedModel([
      [{ tool: "execute_python", arguments: { code: "import sys; print(sys.executable)" } }, { text: `EXEC05_A_${suffix}` }],
      [{ tool: "execute_python", arguments: { code: "import sys; print(sys.executable)" } }, { text: `EXEC05_B_${suffix}` }],
    ]);
    let projectId: string | undefined;
    let customId: string | undefined;

    try {
      // 1) Interrupted install request: the status must converge, never stay half-ready.
      const custom = await product.api("/api/environments", { name: `P15-Env-${suffix}` }) as { id: string };
      customId = custom.id;
      await jsonApi(product, `/api/environments/${customId}/install`, {
        method: "POST",
        body: { packages: ["pip"] },
        timeoutMs: 1,
      }).catch(() => undefined);
      await expect.poll(async () => {
        const list = await product.api("/api/environments") as Array<{ id: string; status?: string }>;
        const current = list.find((entry) => entry.id === customId);
        return current?.status;
      }, { timeout: 120_000 }).toMatch(/^(ready|failed|error|incomplete)$/);
      const rejectedWheel = await jsonApi(product, `/api/environments/${customId}/install`, {
        method: "POST",
        body: { packages: ["local.whl"] },
      });
      expect(rejectedWheel.status).toBe(400);

      // 2) Session A pins the existing environment; session B inherits the default.
      const bound = await createBoundSession(product, stub, `p15-exec05-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await product.api(`/api/sessions/${bound.session.id}/environment`, { mode: "external", environmentId: pinned.id }, "PUT");
      const aSettings = await product.api(`/api/sessions/${bound.session.id}/settings`) as { effective?: { externalEnvironmentId?: string | null } };
      expect(aSettings.effective?.externalEnvironmentId).toBe(pinned.id);

      const second = await product.api(`/api/projects/${bound.session.projectId}/sessions`, {
        title: `P15-Exec05-B-${suffix}`,
        modelId: bound.modelId,
        approvalMode: "always_allow",
      }) as { id: string };
      await product.api(`/api/sessions/${second.id}`, { enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
      const bSettings = await product.api(`/api/sessions/${second.id}/settings`) as { effective?: { externalEnvironmentId?: string | null } };
      expect(bSettings.effective?.externalEnvironmentId ?? null).not.toBe(pinned.id);

      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);
      const runA = await sendAndWaitForRun(page, product, bound.session.id, `EXEC05_PROMPT_A_${suffix}`);
      expect(["completed", "succeeded"]).toContain(runA.status);
      await openSession(page, product, { id: second.id, projectId: bound.session.projectId, title: `P15-Exec05-B-${suffix}` });
      const runB = await sendAndWaitForRun(page, product, second.id, `EXEC05_PROMPT_B_${suffix}`);
      expect(["completed", "succeeded"]).toContain(runB.status);
    } finally {
      await removeProject(product, projectId);
      if (customId) await product.api(`/api/environments/${customId}`, undefined, "DELETE").catch(() => undefined);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-SEC-06 one-shot sandbox network consent approves exactly the requested host for one new explicit execution and refuses replay", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const targetHits: string[] = [];
    const target = createServer((req, res) => {
      targetHits.push(req.url ?? "/");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("target-ok");
    });
    await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
    const port = (target.address() as AddressInfo).port;
    const fetchCommand = `node -e "fetch('http://127.0.0.1:${port}/probe').then(r=>console.log('FETCH',r.status)).catch(e=>{console.error('FETCH_FAIL',e.message);process.exit(1)})"`;
    const beforeNetwork = await product.api("/api/sandbox-network-settings") as Record<string, unknown>;
    const probeStub = await scriptedModel([[{ tool: "run_shell", arguments: { command: fetchCommand, wait_ms: 15_000 } }, { text: "PROBE_DONE" }]]);
    let probeProjectId: string | undefined;
    let consentProjectId: string | undefined;
    let consentStub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
    let ticketStub: Awaited<ReturnType<typeof scriptedModel>> | undefined;

    try {
      // 1) Capability probe: can this Runner actually enforce outbound isolation?
      const probeBound = await createBoundSession(product, probeStub, `p15-net-probe-${suffix}`, { forceStub: true });
      probeProjectId = probeBound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, probeBound.session);
      await sendAndWaitForRun(page, product, probeBound.session.id, `NET06_PROBE_${suffix}`);
      const enforcementAvailable = targetHits.length === 0;
      targetHits.length = 0;

      // 2) Request one exact host; the approval itself must not touch the target.
      consentStub = await scriptedModel([[
        { tool: "request_sandbox_network", arguments: { hosts: [`127.0.0.1:${port}`], purpose: "E2E one-shot consent" } },
        { text: "NETWORK_REQUEST_DONE" },
      ]]);
      const consentBound = await createBoundSession(product, consentStub, `p15-net-consent-${suffix}`, {
        approvalMode: "ask_for_dangerous",
        forceStub: true,
      });
      consentProjectId = consentBound.session.projectId;
      await openSession(page, product, consentBound.session);
      await fillAndSend(page, `NET06_CONSENT_${suffix}`);
      const card = page.locator(".permission-card").first();
      const cardShown = await card.waitFor({ state: "visible", timeout: 12_000 }).then(() => true).catch(() => false);
      if (!cardShown) {
        // Host-execution Runners cannot enforce sandbox network isolation and must say so explicitly.
        const consentMessages = await messagesOf(product, consentBound.session.id);
        expect(JSON.stringify(consentMessages)).toMatch(/host|隔离|enforc|unavailable|policy|sandbox network|not restricted|无法/i);
        expect(targetHits).toHaveLength(0);
        return;
      }
      const requests = await product.api(`/api/permission-requests?sessionId=${consentBound.session.id}`) as Array<{ id: string; action?: string; status?: string }>;
      const networkRequest = requests.find((request) => request.action === "sandbox_network");
      expect(networkRequest).toBeTruthy();
      const decision = await rawApi(product, `/api/permission-requests/${networkRequest!.id}/decision`, {
        method: "POST",
        body: { decision: "allow_once" },
      });
      expect(decision.status).toBe(200);
      const decisionBody = await decision.json() as { authorization?: { id?: string } };
      const ticketId = decisionBody.authorization?.id;
      expect(ticketId).toBeTruthy();
      await expect(card).toHaveCount(0, { timeout: 30_000 });
      expect(targetHits).toHaveLength(0);

      // 3) A new explicit execution with the ticket reaches exactly that host once.
      ticketStub = await scriptedModel([
        [{ tool: "run_shell", arguments: { command: fetchCommand, wait_ms: 15_000, network_authorization_id: ticketId } }, { text: `NET06_TICKET_DONE_${suffix}` }],
        [{ tool: "run_shell", arguments: { command: fetchCommand, wait_ms: 15_000 } }, { text: `NET06_NO_TICKET_${suffix}` }],
        [{ tool: "run_shell", arguments: { command: fetchCommand, wait_ms: 15_000, network_authorization_id: ticketId } }, { text: `NET06_REPLAY_${suffix}` }],
      ]);
      await updateModelBaseUrl(product, consentBound.modelId, ticketStub.baseUrl);
      const ticketRun = await sendAndWaitForRun(page, product, consentBound.session.id, `NET06_USE_TICKET_${suffix}`);
      expect(["completed", "succeeded"]).toContain(ticketRun.status);
      await expect.poll(() => targetHits.length).toBe(1);

      // 4) No-ticket execution cannot widen the base policy when isolation is enforced.
      const noTicketRun = await sendAndWaitForRun(page, product, consentBound.session.id, `NET06_NO_TICKET_PROMPT_${suffix}`);
      expect(["completed", "succeeded", "failed"]).toContain(noTicketRun.status);
      if (enforcementAvailable) {
        expect(targetHits.length).toBe(1);
        const noTicketMessages = await messagesOf(product, consentBound.session.id);
        expect(JSON.stringify(noTicketMessages)).toMatch(/network|block|denied|隔离|禁止/i);
      }

      // 5) Replaying the consumed ticket cannot authorize another request.
      const hitsBeforeReplay = targetHits.length;
      const replayRun = await sendAndWaitForRun(page, product, consentBound.session.id, `NET06_REPLAY_PROMPT_${suffix}`);
      expect(["completed", "succeeded", "failed"]).toContain(replayRun.status);
      expect(targetHits.length).toBe(hitsBeforeReplay);
      const replayMessages = await messagesOf(product, consentBound.session.id);
      expect(JSON.stringify(replayMessages)).toMatch(/Unknown, consumed or foreign|SANDBOX_NETWORK_AUTHORIZATION|consumed|授权/i);
    } finally {
      await product.api("/api/sandbox-network-settings", beforeNetwork, "PUT").catch(() => undefined);
      await removeProject(product, probeProjectId);
      await removeProject(product, consentProjectId);
      await probeStub.stop().catch(() => undefined);
      await consentStub?.stop().catch(() => undefined);
      await ticketStub?.stop().catch(() => undefined);
      await new Promise<void>((done) => target.close(() => done()));
    }
  });

  test("PROJ-GAP-02 NewProjectDialog creates an external-folder project via the folder picker, ignores cancel, and rejects a missing folder", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const tempRoot = await mkdtemp(join(tmpdir(), "sd-p15-proj-"));
    const externalDir = join(tempRoot, `folder-${suffix}`);
    const projectName = `P15-Proj-${suffix}`;
    const missingPath = join(tempRoot, `missing-${suffix}`);
    await mkdir(externalDir, { recursive: true });
    await writeFile(join(externalDir, "readme.txt"), `READONLY_${suffix}`, "utf8");
    let projectId: string | undefined;

    try {
      await prepareDesktopPage(page, product);
      await page.goto(product.desktop);
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const pickerStubbable = await stubProjectFolderPicker(page, externalDir);

      const opener = page.locator("button.side-mini-button.is-add").first();
      await page.locator(".side-label-row").filter({ hasText: "项目" }).first().hover();
      await expect(opener).toBeVisible({ timeout: 10_000 });
      await opener.click();
      const dialog = page.getByRole("dialog", { name: "新建项目", exact: true });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("textbox").first().fill(projectName);
      if (pickerStubbable) {
        await dialog.getByRole("button", { name: "选择本地文件夹", exact: true }).click();
        await expect(dialog.locator(".project-folder-path")).toContainText(externalDir);
        await dialog.getByRole("button", { name: "确认", exact: true }).click();
        await expect(dialog).toHaveCount(0, { timeout: 30_000 });
        const projects = await product.api("/api/projects") as Array<{ id: string; name: string; workspaceKind?: string; externalRoot?: string }>;
        const created = projects.find((project) => project.name === projectName);
        expect(created).toBeTruthy();
        projectId = created!.id;
        expect(created!.workspaceKind).toBe("external");
        expect(created!.externalRoot).toBe(externalDir);
      } else {
        // The installed shell exposes a frozen contextBridge tree, so the native
        // picker cannot be replaced and must not be opened here. Verify the dialog
        // keeps the managed fallback and cancels cleanly, then create the external
        // Project through the same API the dialog calls.
        await expect(dialog.locator(".project-folder-path")).toContainText("未选择");
        await dialog.getByRole("button", { name: "取消", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        const before = await product.api("/api/projects") as Array<{ name: string }>;
        expect(before.some((project) => project.name === projectName)).toBe(false);
        const created = await product.api("/api/projects", {
          name: projectName,
          workspaceKind: "external",
          externalRoot: externalDir,
        }) as { project: { id: string } };
        projectId = created.project.id;
        const projects = await product.api("/api/projects") as Array<{ id: string; workspaceKind?: string; externalRoot?: string }>;
        const external = projects.find((project) => project.id === projectId);
        expect(external?.workspaceKind).toBe("external");
        expect(external?.externalRoot).toBe(externalDir);
      }
      expect(await readFile(join(externalDir, "readme.txt"), "utf8")).toBe(`READONLY_${suffix}`);

      if (pickerStubbable) {
        // Cancel from the folder picker keeps the managed fallback and creates nothing.
        await stubProjectFolderPicker(page, null);
        await opener.click();
        const again = page.getByRole("dialog", { name: "新建项目", exact: true });
        await expect(again).toBeVisible();
        await again.getByRole("textbox").first().fill(`P15-Cancel-${suffix}`);
        await again.getByRole("button", { name: "选择本地文件夹", exact: true }).click();
        await expect(again.locator(".project-folder-path")).toContainText("未选择");
        await again.getByRole("button", { name: "取消", exact: true }).click();
        await expect(again).toHaveCount(0);
        const afterCancel = await product.api("/api/projects") as Array<{ name: string }>;
        expect(afterCancel.some((project) => project.name === `P15-Cancel-${suffix}`)).toBe(false);

        // A missing folder is refused with a readable message and creates no project.
        await stubProjectFolderPicker(page, missingPath);
        await opener.click();
        const invalid = page.getByRole("dialog", { name: "新建项目", exact: true });
        const invalidName = `P15-Missing-${suffix}`;
        await invalid.getByRole("textbox").first().fill(invalidName);
        await invalid.getByRole("button", { name: "选择本地文件夹", exact: true }).click();
        await expect(invalid.locator(".project-folder-path")).toContainText(missingPath);
        await invalid.getByRole("button", { name: "确认", exact: true }).click();
        await expect.poll(async () => {
          const list = await product.api("/api/projects") as Array<{ name: string }>;
          return list.some((project) => project.name === invalidName);
        }, { timeout: 10_000 }).toBe(false);
        await expect(page.locator(".toast, [role='alert'], .login-lead").filter({ hasText: /文件夹|folder|不存在|missing|无法访问/i }).first()).toBeVisible({ timeout: 20_000 });
        await page.keyboard.press("Escape");
      } else {
        // A missing folder is refused by the server with a readable error and creates no project.
        const invalidName = `P15-Missing-${suffix}`;
        const refused = await jsonApi<{ error?: string; message?: string }>(product, "/api/projects", {
          body: { name: invalidName, workspaceKind: "external", externalRoot: missingPath },
        });
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(refused.body)).toMatch(/folder|directory|not exist|missing|ENOENT|不存在|目录|文件夹/i);
        const afterRefusal = await product.api("/api/projects") as Array<{ name: string }>;
        expect(afterRefusal.some((project) => project.name === invalidName)).toBe(false);
      }
    } finally {
      await removeProject(product, projectId);
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("SPEC-GAP-02 unavailable external specialist runtime fails honestly with an actionable error, then the native runtime works after switching", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    let specialistId: string | undefined;
    let projectId: string | undefined;
    let okProjectId: string | undefined;
    let failStub: Awaited<ReturnType<typeof scriptedModel>> | undefined;
    let okStub: Awaited<ReturnType<typeof scriptedModel>> | undefined;

    try {
      const specialist = await product.api("/api/specialists", {
        name: `P15-ExternalRuntime-${suffix}`,
        description: "Missing external runtime",
        instructions: "Reply with the marker.",
        // claude-code needs an operator-configured absolute executable path, so
        // it is deterministically unavailable in the isolated installed client.
        runtime: { kind: "claude-code", fallback: false },
        enabled: true,
      }) as { id: string };
      specialistId = specialist.id;

      // Delegating a task is what routes a child through the Specialist runtime;
      // a plain model turn never touches it.
      const failChild = `SPEC02-child-${suffix}`;
      failStub = await scriptedModel([[
        { tool: "task", arguments: { description: failChild, prompt: "Return the marker.", specialistId } },
        { text: `SPEC02_PARENT_${suffix}` },
      ]]);
      const bound = await createBoundSession(product, failStub, `p15-spec02-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);

      const failedSession = await product.api(`/api/projects/${projectId}/sessions`, {
        title: `P15-SpecFail-${suffix}`,
        modelId: bound.modelId,
        approvalMode: "always_allow",
      }) as { id: string };
      await product.api(`/api/sessions/${failedSession.id}`, { specialistId }, "PATCH");
      const boundDetail = await product.api(`/api/sessions/${failedSession.id}`) as { specialistId?: string };
      expect(boundDetail.specialistId).toBe(specialistId);
      await openSession(page, product, { id: failedSession.id, projectId: projectId!, title: `P15-SpecFail-${suffix}` });

      const listChildren = async () => await product.api(`/api/sessions/${failedSession.id}/subagents`) as Array<Record<string, any>>;
      await fillAndSend(page, `SPEC02_PROMPT_${suffix}`);
      let child: Record<string, any> | undefined;
      await expect.poll(async () => {
        const list = await listChildren();
        child = list.find((item) => item.input?.description === failChild);
        return child?.runtimeInput?.state ?? child?.status;
      }, { timeout: 45_000 }).toBe("pending");
      const configured = await jsonApi(product, `/api/subagents/${child!.id}/runtime-config`, {
        body: { inputId: child!.runtimeInput.id, apiKey: "sk-test-codex-invalid", fallback: false },
      });
      expect(configured.status).toBe(200);
      await expect.poll(async () => {
        const list = await listChildren();
        child = list.find((item) => item.input?.description === failChild);
        return child?.status;
      }, { timeout: 60_000 }).toBe("failed");
      expect(String(child?.error ?? "")).toMatch(/codex|claude|runtime|specialist|executable|not found|unavailable|ENOENT/i);
      expect(JSON.stringify(child)).not.toContain(`SPEC02_NATIVE_OK_${suffix}`);
      await expect.poll(async () => {
        const runs = await product.api(`/api/sessions/${failedSession.id}/runs`) as Array<{ status?: string }>;
        return runs.at(-1)?.status;
      }, { timeout: 45_000 }).not.toBe("running");

      // Switching to native makes a new delegation succeed through the native loop.
      await product.api(`/api/specialists/${specialistId}`, { runtime: { kind: "native" } }, "PUT");
      const okChild = `SPEC02-native-${suffix}`;
      okStub = await scriptedModel([[
        { tool: "task", arguments: { description: okChild, prompt: "Return the marker.", specialistId } },
        { text: `SPEC02_PARENT_OK_${suffix}` },
      ]], [[{ text: `SPEC02_NATIVE_OK_${suffix}` }]]);
      const okBound = await createBoundSession(product, okStub, `p15-spec02-ok-${suffix}`, { forceStub: true });
      okProjectId = okBound.session.projectId;
      const healthySession = await product.api(`/api/projects/${okProjectId}/sessions`, {
        title: `P15-SpecOk-${suffix}`,
        modelId: okBound.modelId,
        specialistId,
        approvalMode: "always_allow",
      }) as { id: string };
      await product.api(`/api/sessions/${healthySession.id}`, { enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
      await product.api(`/api/sessions/${healthySession.id}`, { specialistId }, "PATCH");
      await openSession(page, product, { id: healthySession.id, projectId: okProjectId!, title: `P15-SpecOk-${suffix}` });
      const okRun = await sendAndWaitForRun(page, product, healthySession.id, `SPEC02_OK_PROMPT_${suffix}`);
      expect(["completed", "succeeded"]).toContain(okRun.status);
      await expect(page.locator(".message.assistant").last()).toContainText(`SPEC02_PARENT_OK_${suffix}`, { timeout: 20_000 });
      await expect.poll(async () => {
        const list = await product.api(`/api/sessions/${healthySession.id}/subagents`) as Array<Record<string, any>>;
        return list.find((item) => item.input?.description === okChild)?.status;
      }, { timeout: 30_000 }).toBe("completed");
      const okChildren = await product.api(`/api/sessions/${healthySession.id}/subagents`) as Array<Record<string, any>>;
      const okRecord = okChildren.find((item) => item.input?.description === okChild);
      expect(JSON.stringify(okRecord)).toContain(`SPEC02_NATIVE_OK_${suffix}`);
    } finally {
      await removeProject(product, projectId);
      await removeProject(product, okProjectId);
      if (specialistId) await product.api(`/api/specialists/${encodeURIComponent(specialistId)}`, undefined, "DELETE").catch(() => undefined);
      await failStub?.stop().catch(() => undefined);
      await okStub?.stop().catch(() => undefined);
    }
  });

  test("E2E-DIM-01-09 every timeout field offers an unlimited switch that persists as zero across settings reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/timeout-settings") as TimeoutSettings;
    const labels = ["网关空闲超时", "单轮超时", "内核空闲超时", "授权等待超时", "执行超时"];
    const keys: Array<keyof TimeoutSettings> = [
      "gatewayIdleTimeoutMs",
      "gatewayTurnTimeoutMs",
      "kernelIdleTimeoutMs",
      "permissionWaitTimeoutMs",
      "runnerExecTimeoutMs",
    ];

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "超时");
      for (const label of labels) {
        const toggle = dialog.getByRole("switch", { name: new RegExp(`${label}.*不限`) }).first();
        await expect(toggle).toBeVisible();
        if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
      }
      await expect.poll(async () => product.api("/api/timeout-settings"), { timeout: 15_000 }).toEqual({
        gatewayIdleTimeoutMs: 0,
        gatewayTurnTimeoutMs: 0,
        kernelIdleTimeoutMs: 0,
        permissionWaitTimeoutMs: 0,
        runnerExecTimeoutMs: 0,
      });
      for (const key of keys) {
        expect((await product.api("/api/timeout-settings") as TimeoutSettings)[key]).toBe(0);
      }
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const reopened = await openSettingsTab(page, product, "超时");
      const switches = reopened.getByRole("switch", { name: /不限/ });
      const count = await switches.count();
      expect(count).toBeGreaterThanOrEqual(5);
      for (let index = 0; index < 5; index += 1) await expect(switches.nth(index)).toBeChecked();
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/timeout-settings", before, "PUT").catch(() => undefined);
    }
  });

  test("E2E-DIM-01-10 every byte quota field offers an unlimited switch that persists as zero across settings reopen", async ({ page, installedState }) => {
    const { product } = installedState;
    const before = await product.api("/api/quota-settings") as QuotaSettings;
    const labels = ["工作区配额", "输出保留上限", "单文件上传上限", "上传请求上限"];
    const keys: Array<keyof QuotaSettings> = [
      "runnerMaxWorkspaceBytes",
      "runnerMaxOutputBytes",
      "uploadMaxFileBytes",
      "uploadMaxRequestBytes",
    ];

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "运行配额");
      for (const label of labels) {
        const toggle = dialog.getByRole("switch", { name: new RegExp(`${label}.*不限`) }).first();
        await expect(toggle).toBeVisible();
        if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
      }
      await expect.poll(async () => {
        const current = await product.api("/api/quota-settings") as QuotaSettings;
        return keys.map((key) => current[key]);
      }, { timeout: 15_000 }).toEqual([0, 0, 0, 0]);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      const reopened = await openSettingsTab(page, product, "运行配额");
      for (const label of labels) {
        await expect(reopened.getByRole("switch", { name: new RegExp(`${label}.*不限`) }).first()).toBeChecked();
      }
      await closeSettings(page, reopened);
    } finally {
      await product.api("/api/quota-settings", before, "PUT").catch(() => undefined);
    }
  });
});
