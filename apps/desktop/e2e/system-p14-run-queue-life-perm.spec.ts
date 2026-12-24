// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P14 run acceptance/retry idempotency, queue boundaries, restart
 *   recovery, and concurrent permission decisions on the installed client.
 * Cases: E2E-RISK-RUN-01, E2E-RISK-RUN-02, E2E-RISK-RUN-07,
 *   E2E-RISK-QUEUE-02, E2E-RISK-QUEUE-03, E2E-RISK-QUEUE-06,
 *   E2E-RISK-LIFE-01, E2E-RISK-LIFE-02, E2E-RISK-PERM-03.
 * Steps:
 *   1. Wrap the loopback scripted model in a fault proxy that drops the reply
 *      after the upstream accepted it, and assert one visible result/tool side
 *      effect.
 *   2. Hold the first run while a second one is queued; exercise deliver/withdraw,
 *      archive/delete conflicts, and cancel at the turn boundary.
 *   3. Force an application restart with an active run and with a queued row.
 *   4. Race two allow_once decisions against the same permission request.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached
 *   via CDP with isolated userData/dataDir.
 * Type: mocked
 * LLM: Deterministic scriptedModel loopback stubs only.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: Loopback fault proxy only.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and
 *   temporary files.
 */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { scriptedModel } from "../../../test/helpers/journeys.ts";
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
  dismissFirstRunGuide,
  jsonApi,
  listRuns,
  randomSuffix,
  rawApi,
  removeModel,
  removeProject,
  startFaultProxy,
  waitForRunCount,
  waitForRunsIdle,
} from "./system-dedup-helpers.js";

async function fillAndSend(page: Page, text: string): Promise<void> {
  const composer = page.locator("#composer-textarea");
  await expect(composer).toBeVisible();
  await composer.fill(text);
  if ((await composer.inputValue()) !== text) await composer.fill(text);
  const send = page.getByRole("button", { name: "发送", exact: true });
  if (await send.isVisible().catch(() => false)) {
    await expect(send).toBeEnabled({ timeout: 30_000 });
    await send.click();
    return;
  }
  // While a run is active the send button becomes Stop; Enter still queues the message.
  await composer.press("Enter");
}

function sessionMessages(product: InstalledProduct, sessionId: string): Promise<Array<Record<string, unknown>>> {
  return product.api(`/api/sessions/${sessionId}`).then((session: { messages?: Array<Record<string, unknown>> }) => session.messages ?? []);
}

function countMessageHits(messages: Array<Record<string, unknown>>, role: string, marker: string): number {
  return messages.filter((message) => message.role === role && JSON.stringify(message).includes(marker)).length;
}

async function registerModel(product: InstalledProduct, label: string, baseUrl: string): Promise<{ id: string }> {
  return product.api("/api/models", {
    apiProtocol: "openai-chat-completions",
    apiToken: "dedup-test-token",
    baseUrl,
    model: `dedup-${label}`,
    name: `Dedup ${label}`,
  }) as Promise<{ id: string }>;
}

async function patchSession(product: InstalledProduct, sessionId: string, patch: Record<string, unknown>): Promise<void> {
  await product.api(`/api/sessions/${sessionId}`, patch, "PATCH");
}

test.describe("P14 run idempotency, queue boundaries, restart recovery, permission races", { tag: [...P0_TAGS] }, () => {
  test("E2E-RISK-RUN-01 submitted run whose reply was lost produces one user message and one final answer after retry", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const promptMarker = `RUN01_PROMPT_${suffix}`;
    const answerMarker = `RUN01_ANSWER_${suffix}`;
    const stub = await scriptedModel([[{ text: answerMarker }], [{ text: answerMarker }], [{ text: answerMarker }]]);
    const proxy = await startFaultProxy(stub.baseUrl);
    let modelId: string | undefined;
    let projectId: string | undefined;

    try {
      const model = await registerModel(product, `run01-${suffix}`, proxy.url);
      modelId = model.id;
      const target = await createNamedSession(product, `p14-run01-${suffix}`, {
        enabledSkillIds: [],
        modelId: model.id,
        skillSelectionMode: "selected",
      });
      projectId = target.projectId;
      await patchSession(product, target.sessionId, { approvalMode: "always_allow" });
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });

      proxy.setDropWhen((body) => JSON.stringify(body ?? "").includes(promptMarker));
      const run = await sendAndWaitForRun(page, product, target.sessionId, promptMarker);

      expect(["completed", "succeeded"]).toContain(run.status);
      expect(proxy.dropCount()).toBe(1);
      const messages = await sessionMessages(product, target.sessionId);
      expect(countMessageHits(messages, "user", promptMarker)).toBe(1);
      expect(countMessageHits(messages, "assistant", answerMarker)).toBe(1);
      expect(await listRuns(product, target.sessionId)).toHaveLength(1);
      await expect(page.locator(".message.assistant").filter({ hasText: answerMarker })).toHaveCount(1);
    } finally {
      await removeProject(product, projectId);
      await removeModel(product, modelId);
      await proxy.close().catch(() => undefined);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-RUN-02 lost host-tool receipt executes the side effect once and yields one final answer", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const fileName = `run02-counter-${suffix}.txt`;
    const answerMarker = `RUN02_DONE_${suffix}`;
    const stub = await scriptedModel([
      [
        { tool: "write_file", arguments: { path: fileName, content: "x" } },
        { text: answerMarker },
      ],
      [{ text: answerMarker }],
      [{ text: answerMarker }],
    ]);
    const proxy = await startFaultProxy(stub.baseUrl);
    let modelId: string | undefined;
    let projectId: string | undefined;

    try {
      const model = await registerModel(product, `run02-${suffix}`, proxy.url);
      modelId = model.id;
      const target = await createNamedSession(product, `p14-run02-${suffix}`, {
        enabledSkillIds: [],
        modelId: model.id,
        skillSelectionMode: "selected",
      });
      projectId = target.projectId;
      await patchSession(product, target.sessionId, { approvalMode: "always_allow" });
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });

      // Drop the model reply that carries the host tool result, not the tool call itself.
      proxy.setDropWhen((body) => {
        const candidate = body as { messages?: Array<{ role?: string }> } | undefined;
        return Array.isArray(candidate?.messages) && candidate.messages.some((message) => message.role === "tool");
      });
      const run = await sendAndWaitForRun(page, product, target.sessionId, `RUN02_PROMPT_${suffix}`);

      expect(["completed", "succeeded"]).toContain(run.status);
      expect(proxy.dropCount()).toBe(1);
      const counterPath = resolve(product.data, "projects", target.projectId, "sessions", target.sessionId, "workspace", fileName);
      expect(existsSync(counterPath)).toBe(true);
      const lines = (await readFile(counterPath, "utf8")).split(/\r?\n/).filter((line) => line.trim() !== "");
      expect(lines).toHaveLength(1);
      const messages = await sessionMessages(product, target.sessionId);
      expect(countMessageHits(messages, "assistant", answerMarker)).toBe(1);
    } finally {
      await removeProject(product, projectId);
      await removeModel(product, modelId);
      await proxy.close().catch(() => undefined);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-RUN-07 large tool output is persisted and does not block the next turn", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const doneMarker = `RUN07_DONE_${suffix}`;
    const nextMarker = `RUN07_NEXT_${suffix}`;
    const stub = await scriptedModel([
      [
        { tool: "run_shell", arguments: { command: `node -e "process.stdout.write('X'.repeat(200000))"`, wait_ms: 30_000 } },
        { text: doneMarker },
      ],
      [{ text: nextMarker }],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p14-run07-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const first = await sendAndWaitForRun(page, product, bound.session.id, `RUN07_BIG_${suffix}`);
      expect(["completed", "succeeded"]).toContain(first.status);
      await expect(page.locator(".message.assistant").last()).toContainText(doneMarker, { timeout: 20_000 });
      await expect(page.locator("#composer-textarea")).toBeEnabled();

      const runs = await listRuns(product, bound.session.id);
      const events = runs[0] ? await product.api(`/api/sessions/${bound.session.id}/runs/${runs[0].id}/events?after=0`) : [];
      const serialized = JSON.stringify(events);
      expect(serialized).toContain("tool.completed");
      expect(serialized).not.toContain("tool.failed");

      const second = await sendAndWaitForRun(page, product, bound.session.id, `RUN07_FOLLOW_${suffix}`);
      expect(["completed", "succeeded"]).toContain(second.status);
      await expect(page.locator(".message.assistant").last()).toContainText(nextMarker, { timeout: 20_000 });
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-QUEUE-02 deliver then withdraw before the turn boundary leaves the queued message out of that turn but keeps it queued", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p14-q02-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "always_allow",
    });
    let projectId: string | undefined = target.projectId;

    try {
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      product.protocol.hold = true;

      await fillAndSend(page, `QUEUE02_FIRST_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 1 && runs[0]!.status === "running");

      await fillAndSend(page, `QUEUE02_SECOND_${suffix}`);
      const queued = await waitForRunCount(product, target.sessionId, (runs) => (
        runs.length === 2 && runs.some((run) => run.status === "queued")
      ));
      const queuedRun = queued.find((run) => run.status === "queued")!;

      // Press ↑ (deliver), then withdraw before the boundary arrives.
      const delivered = await product.api(`/api/sessions/${target.sessionId}/runs/${queuedRun.id}/deliver`, {}, "POST") as {
        status: string;
        sendNowRequestedAt?: string;
      };
      expect(delivered.status).toBe("queued");
      expect(delivered.sendNowRequestedAt).toBeTruthy();
      const withdrawn = await product.api(`/api/sessions/${target.sessionId}/runs/${queuedRun.id}/deliver`, undefined, "DELETE") as {
        status: string;
        sendNowRequestedAt?: string;
        userMessageId?: string;
      };
      expect(withdrawn.status).toBe("queued");
      expect(withdrawn.sendNowRequestedAt).toBeUndefined();
      expect(withdrawn.userMessageId).toBeUndefined();

      product.protocol.release();
      const settled = await waitForRunsIdle(product, target.sessionId, 90_000);
      expect(settled).toHaveLength(2);
      expect(settled.every((run) => ["completed", "succeeded"].includes(run.status))).toBe(true);
      const messages = await sessionMessages(product, target.sessionId);
      expect(countMessageHits(messages, "user", `QUEUE02_FIRST_${suffix}`)).toBe(1);
      expect(countMessageHits(messages, "user", `QUEUE02_SECOND_${suffix}`)).toBe(1);
    } finally {
      product.protocol.hold = false;
      product.protocol.release();
      await removeProject(product, projectId);
      projectId = undefined;
    }
  });

  test("E2E-RISK-QUEUE-03 archive/delete during an active run with a queued row is refused, then the queued run drains exactly once", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p14-q03-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "always_allow",
    });
    let projectId: string | undefined = target.projectId;

    try {
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      product.protocol.hold = true;

      await fillAndSend(page, `QUEUE03_FIRST_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 1 && runs[0]!.status === "running");
      await fillAndSend(page, `QUEUE03_SECOND_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 2 && runs.some((run) => run.status === "queued"));

      const archive = await jsonApi(product, `/api/sessions/${target.sessionId}/archive`, { method: "POST", body: {} });
      expect(archive.status).toBe(409);
      const deleteProject = await jsonApi(product, `/api/projects/${target.projectId}`, {
        method: "DELETE",
        body: { confirmationId: target.projectId },
      });
      expect(deleteProject.status).toBe(409);
      const stillQueued = await listRuns(product, target.sessionId);
      expect(stillQueued.filter((run) => run.status === "queued")).toHaveLength(1);
      expect(stillQueued).toHaveLength(2);

      product.protocol.release();
      const settled = await waitForRunsIdle(product, target.sessionId, 90_000);
      expect(settled).toHaveLength(2);
      expect(settled.every((run) => ["completed", "succeeded"].includes(run.status))).toBe(true);
      const messages = await sessionMessages(product, target.sessionId);
      expect(countMessageHits(messages, "user", `QUEUE03_FIRST_${suffix}`)).toBe(1);
      expect(countMessageHits(messages, "user", `QUEUE03_SECOND_${suffix}`)).toBe(1);

      const archived = await product.api(`/api/sessions/${target.sessionId}/archive`, {}, "POST") as { archivedAt?: string };
      expect(archived.archivedAt).toBeTruthy();
      await removeProject(product, projectId);
      projectId = undefined;
    } finally {
      product.protocol.hold = false;
      product.protocol.release();
      await removeProject(product, projectId);
    }
  });

  test("E2E-RISK-QUEUE-06 cancelling the active run and double-cancelling at the boundary leaves one terminal state and drains the queued row", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p14-q06-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "always_allow",
    });
    let projectId: string | undefined = target.projectId;

    try {
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      product.protocol.hold = true;

      await fillAndSend(page, `QUEUE06_FIRST_${suffix}`);
      const first = (await waitForRunCount(product, target.sessionId, (runs) => runs.length === 1 && runs[0]!.status === "running"))[0]!;
      await fillAndSend(page, `QUEUE06_SECOND_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 2 && runs.some((run) => run.status === "queued"));

      const cancelFirst = await jsonApi(product, `/api/sessions/${target.sessionId}/runs/${first.id}/cancel`, { method: "POST", body: {} });
      expect([200, 202]).toContain(cancelFirst.status);
      await waitForRunCount(product, target.sessionId, (runs) => {
        const cancelled = runs.find((run) => run.id === first.id);
        return cancelled !== undefined && !["queued", "running", "blocked"].includes(cancelled.status);
      });
      const firstState = (await listRuns(product, target.sessionId)).find((run) => run.id === first.id)!;
      const cancelAgain = await jsonApi(product, `/api/sessions/${target.sessionId}/runs/${first.id}/cancel`, { method: "POST", body: {} });
      expect([200, 202, 404, 409]).toContain(cancelAgain.status);
      const firstAfter = (await listRuns(product, target.sessionId)).find((run) => run.id === first.id)!;
      expect(firstAfter.status).toBe(firstState.status);

      product.protocol.release();
      // After a user Stop the held queue keeps the remaining row queued until
      // the user explicitly sends it now; the row must not be lost or duplicated.
      const afterHold = await waitForRunsIdle(product, target.sessionId, 3_000).catch(async () => listRuns(product, target.sessionId));
      const secondQueued = afterHold.find((run) => run.id !== first.id)!;
      if (secondQueued.status === "queued") {
        const sentNow = await product.api(`/api/sessions/${target.sessionId}/runs/${secondQueued.id}/send-now`, {}, "POST") as { status: string };
        expect(["queued", "running", "completed", "succeeded"]).toContain(sentNow.status);
      }
      const settled = await waitForRunsIdle(product, target.sessionId, 90_000);
      expect(settled).toHaveLength(2);
      expect(["cancelled", "canceled"]).toContain(firstAfter.status);
      const second = settled.find((run) => run.id !== first.id)!;
      expect(["completed", "succeeded"]).toContain(second.status);
      await expect(page.locator("#composer-textarea")).toBeEnabled();
    } finally {
      product.protocol.hold = false;
      product.protocol.release();
      await removeProject(product, projectId);
      projectId = undefined;
    }
  });

  test("E2E-RISK-LIFE-01 forced restart during an active run recovers persisted history without duplicate side effects", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const firstMarker = `LIFE01_FIRST_${suffix}`;
    const recoveredMarker = `LIFE01_RECOVERED_${suffix}`;
    const stub = await scriptedModel([
      [{ text: firstMarker }],
      [{ text: recoveredMarker, delayMs: 5000 }],
      [{ text: recoveredMarker }],
      [{ text: recoveredMarker }],
    ]);
    let projectId: string | undefined;

    try {
      const bound = await createBoundSession(product, stub, `p14-life01-${suffix}`, { forceStub: true });
      projectId = bound.session.projectId;
      await prepareDesktopPage(page, product);
      await openSession(page, product, bound.session);

      const first = await sendAndWaitForRun(page, product, bound.session.id, `LIFE01_PROMPT_ONE_${suffix}`);
      expect(["completed", "succeeded"]).toContain(first.status);
      await expect(page.locator(".message.assistant").last()).toContainText(firstMarker, { timeout: 20_000 });

      await fillAndSend(page, `LIFE01_PROMPT_TWO_${suffix}`);
      await waitForRunCount(product, bound.session.id, (runs) => runs.length === 2 && runs[1]!.status === "running");

      // Force-kill the application tree while the second run is active, then relaunch on the same dataDir.
      page = await product.restartApp();
      await prepareDesktopPage(page, product);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await dismissFirstRunGuide(page);
      await openSession(page, product, bound.session);

      const settled = await waitForRunsIdle(product, bound.session.id, 90_000);
      expect(settled.every((run) => !["queued", "running", "blocked"].includes(run.status))).toBe(true);
      const messages = await sessionMessages(product, bound.session.id);
      expect(countMessageHits(messages, "user", `LIFE01_PROMPT_ONE_${suffix}`)).toBe(1);
      expect(countMessageHits(messages, "user", `LIFE01_PROMPT_TWO_${suffix}`)).toBe(1);
      expect(countMessageHits(messages, "assistant", firstMarker)).toBe(1);

      const third = await sendAndWaitForRun(page, product, bound.session.id, `LIFE01_PROMPT_THREE_${suffix}`);
      expect(["completed", "succeeded"]).toContain(third.status);
      await expect(page.locator(".message.assistant").last()).toContainText(recoveredMarker, { timeout: 30_000 });
      expect(countMessageHits(await sessionMessages(product, bound.session.id), "assistant", recoveredMarker)).toBe(1);
    } finally {
      await removeProject(product, projectId);
      await stub.stop().catch(() => undefined);
    }
  });

  test("E2E-RISK-LIFE-02 forced restart with a queued row does not duplicate the queued message or auto-fire it twice", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p14-life02-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "always_allow",
    });
    let projectId: string | undefined = target.projectId;

    try {
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      product.protocol.hold = true;

      await fillAndSend(page, `LIFE02_FIRST_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 1 && runs[0]!.status === "running");
      await fillAndSend(page, `LIFE02_SECOND_${suffix}`);
      await waitForRunCount(product, target.sessionId, (runs) => runs.length === 2 && runs.some((run) => run.status === "queued"));

      page = await product.restartApp();
      await prepareDesktopPage(page, product);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 60_000 });
      await dismissFirstRunGuide(page);
      product.protocol.release();

      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      const settled = await waitForRunsIdle(product, target.sessionId, 90_000);
      expect(settled.length).toBeLessThanOrEqual(2);
      expect(settled.every((run) => !["queued", "running", "blocked"].includes(run.status))).toBe(true);
      const messages = await sessionMessages(product, target.sessionId);
      expect(countMessageHits(messages, "user", `LIFE02_FIRST_${suffix}`)).toBe(1);
      expect(countMessageHits(messages, "user", `LIFE02_SECOND_${suffix}`)).toBeLessThanOrEqual(1);
      expect(countMessageHits(messages, "assistant", `LIFE02_SECOND_${suffix}`)).toBe(0);

      const follow = await sendAndWaitForRun(page, product, target.sessionId, `LIFE02_FOLLOW_${suffix}`);
      expect(["completed", "succeeded"]).toContain(follow.status);
      expect(countMessageHits(await sessionMessages(product, target.sessionId), "user", `LIFE02_SECOND_${suffix}`)).toBeLessThanOrEqual(1);
    } finally {
      product.protocol.hold = false;
      product.protocol.release();
      await removeProject(product, projectId);
      projectId = undefined;
    }
  });

  test("E2E-RISK-PERM-03 two concurrent allow_once decisions resolve once and leave no pending permission", async ({ page, installedState }) => {
    const { product } = installedState;
    const suffix = randomSuffix();
    const target = await createNamedSession(product, `p14-perm03-${suffix}`, {
      modelId: product.model.id,
      approvalMode: "ask_for_dangerous",
    });
    let projectId: string | undefined = target.projectId;

    try {
      await prepareDesktopPage(page, product);
      await openSession(page, product, { id: target.sessionId, projectId: target.projectId, title: target.title });
      const created = await product.api(`/api/sessions/${target.sessionId}/permission-requests`, {
        action: "artifact_download",
        resource: `artifact:perm03-${suffix}:pdf`,
        summary: "Download permission race artifact",
      }) as { allowed?: boolean; request?: { id: string } };
      const requestId = created.request?.id;
      expect(requestId).toBeTruthy();
      const pending = await product.api(`/api/permission-requests?sessionId=${target.sessionId}`) as Array<{ id: string; state?: string }>;
      expect(pending.some((request) => request.id === requestId && request.state === "pending")).toBe(true);

      const decide = () => rawApi(product, `/api/permission-requests/${requestId}/decision`, {
        method: "POST",
        body: { decision: "allow_once" },
      });
      const [first, second] = await Promise.all([decide(), decide()]);
      const statuses = [first.status, second.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      const conflict = first.status === 409 ? first : second;
      const conflictBody = await conflict.json() as { code?: string };
      expect(conflictBody.code).toBe("PERMISSION_ALREADY_RESOLVED");
      const after = await product.api(`/api/permission-requests?sessionId=${target.sessionId}`) as Array<{ id: string; state?: string }>;
      expect(after.filter((request) => request.id === requestId && request.state === "pending")).toHaveLength(0);
      await removeProject(product, projectId);
      projectId = undefined;
    } finally {
      await removeProject(product, projectId);
    }
  });
});
