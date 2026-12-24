// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared helpers for the deduplicated risk/gap E2E suites (P13-P18).
 *
 * The suites follow the installed-package testing method already used by
 * system-p5..p12: attach to the installed ScienceDiscovery.exe over CDP, drive
 * the real renderer, and use the loopback Control API plus test-owned model
 * stubs for deterministic injection. Nothing here talks to an external service.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import type { InstalledProduct } from "./installed-fixture.js";

export const TOKEN_KEY = "sciencediscovery-token";
export const SESSION_KEY = "sciencediscovery-session";

export type SessionTarget = { projectId: string; sessionId: string; title: string };
export type ClientIdentity = { token: string | null; localSession: string | null; shellSession: string | null };

export type ApiInit = {
  method?: string;
  body?: unknown;
  rawBody?: BodyInit;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

/** Raw fetch against the loopback Control API; never throws on HTTP errors. */
export function rawApi(product: InstalledProduct, path: string, init: ApiInit = {}): Promise<Response> {
  const method = init.method ?? (init.body === undefined && init.rawBody === undefined ? "GET" : "POST");
  const headers: Record<string, string> = {
    authorization: `Bearer ${product.token}`,
    ...(init.headers ?? {}),
  };
  let body: BodyInit | undefined;
  if (init.rawBody !== undefined) {
    body = init.rawBody;
  } else if (init.body !== undefined) {
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    body = JSON.stringify(init.body);
  }
  return fetch(`${product.desktop}${path}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
  });
}

export async function jsonApi<T = unknown>(
  product: InstalledProduct,
  path: string,
  init: ApiInit = {},
): Promise<{ status: number; body: T }> {
  const response = await rawApi(product, path, init);
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    // Keep the raw text for diagnostics assertions.
  }
  return { status: response.status, body: parsed as T };
}

export function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8);
}

export async function createNamedSession(
  product: InstalledProduct,
  label: string,
  patch: Record<string, unknown> = {},
): Promise<SessionTarget> {
  const title = `${label}-${randomSuffix()}`;
  const created = await product.api("/api/projects", { name: `Project-${title}` }) as {
    project: { id: string };
    firstSession: { id: string };
  };
  const sessionId = created.firstSession.id;
  await product.api(`/api/sessions/${sessionId}`, { title, ...patch }, "PATCH");
  return { projectId: created.project.id, sessionId, title };
}

export async function removeProject(product: InstalledProduct, projectId: string | undefined): Promise<void> {
  if (!projectId) return;
  await product.api(`/api/projects/${projectId}`, { confirmationId: projectId }, "DELETE").catch(() => undefined);
}

export async function removeModel(product: InstalledProduct, modelId: string | undefined): Promise<void> {
  if (!modelId) return;
  await product.api(`/api/models/${modelId}`, undefined, "DELETE").catch(() => undefined);
}

export type RunRow = {
  id: string;
  status: string;
  error?: string;
  queueOrder?: number;
  userMessageId?: string;
  sendNowRequestedAt?: string;
  directSend?: boolean;
};

export function listRuns(product: InstalledProduct, sessionId: string): Promise<RunRow[]> {
  return product.api(`/api/sessions/${sessionId}/runs`) as Promise<RunRow[]>;
}

export const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "blocked"]);

export async function waitForRunsIdle(
  product: InstalledProduct,
  sessionId: string,
  timeoutMs = 120_000,
): Promise<RunRow[]> {
  let latest: RunRow[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    latest = await listRuns(product, sessionId);
    if (latest.length > 0 && latest.every((run) => !ACTIVE_RUN_STATUSES.has(run.status))) return latest;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`Runs in session ${sessionId} did not settle: ${JSON.stringify(latest.map((run) => [run.id, run.status]))}`);
}

export async function waitForRunCount(
  product: InstalledProduct,
  sessionId: string,
  predicate: (runs: RunRow[]) => boolean,
  timeoutMs = 60_000,
): Promise<RunRow[]> {
  let latest: RunRow[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    latest = await listRuns(product, sessionId);
    if (predicate(latest)) return latest;
    await new Promise((done) => setTimeout(done, 400));
  }
  throw new Error(`Run list in ${sessionId} never matched: ${JSON.stringify(latest.map((run) => [run.id, run.status, run.queueOrder]))}`);
}

export function sentMessageCount(product: InstalledProduct, sessionId: string): Promise<number> {
  return product.api(`/api/sessions/${sessionId}`).then((session: { messages?: Array<{ role?: string; content?: unknown }> }) => (
    (session.messages ?? []).filter((message) => message.role === "user").length
  ));
}

export async function readSessionMessages(product: InstalledProduct, sessionId: string): Promise<Array<{ role?: string; text?: string; content?: unknown }>> {
  const session = await product.api(`/api/sessions/${sessionId}`) as { messages?: Array<{ role?: string; text?: string; content?: unknown }> };
  return session.messages ?? [];
}

/**
 * Loopback fault proxy used by RUN-01/RUN-02 to drop a response after the
 * upstream model already accepted the request. The upstream is a scriptedModel
 * stub, so the dropped request is still recorded once and is visible to the
 * test through `requests`.
 */
export type FaultProxy = {
  url: string;
  requests: Array<{ path: string; body: unknown; dropped: boolean }>;
  dropCount: () => number;
  setDropWhen: (predicate: ((body: unknown) => boolean) | undefined) => void;
  close: () => Promise<void>;
};

export async function startFaultProxy(upstreamBaseUrl: string): Promise<FaultProxy> {
  const requests: FaultProxy["requests"] = [];
  let dropWhen: ((body: unknown) => boolean) | undefined;
  const upstream = upstreamBaseUrl.replace(/\/+$/, "");

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody: unknown = rawBody;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    } catch {
      // Keep raw text when the request is not JSON.
    }
    const path = req.url ?? "/";
    const target = `${upstream}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (["host", "content-length", "connection", "accept-encoding"].includes(key.toLowerCase())) continue;
      headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    const shouldDrop = dropWhen?.(parsedBody) === true;
    try {
      const upstreamResponse = await fetch(target, {
        method: req.method ?? "POST",
        headers,
        body: rawBody ? rawBody : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      const payload = Buffer.from(await upstreamResponse.arrayBuffer());
      requests.push({ path, body: parsedBody, dropped: shouldDrop });
      if (shouldDrop) {
        // The model already accepted the turn; the caller never sees the reply.
        dropWhen = undefined;
        res.destroy();
        return;
      }
      res.writeHead(upstreamResponse.status, {
        "content-type": upstreamResponse.headers.get("content-type") ?? "application/json",
      });
      res.end(payload);
    } catch (error) {
      requests.push({ path, body: parsedBody, dropped: false });
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `proxy upstream failed: ${String(error)}` } }));
    }
  };

  const server = createServer((req, res) => {
    void forward(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    dropCount: () => requests.filter((request) => request.dropped).length,
    setDropWhen: (predicate) => { dropWhen = predicate; },
    close: () => new Promise<void>((done) => { server.close(() => done()); }),
  };
}

/** Snapshot the local token + account session (localStorage and shell safeStorage bridge). */
export function readClientIdentity(page: Page): Promise<ClientIdentity> {
  return page.evaluate(({ tokenKey, sessionKey }) => {
    const shell = (window as unknown as {
      sdShell?: { accountSessionStorage?: { getItem?: (key: string) => string | null } };
    }).sdShell;
    let shellSession: string | null = null;
    try {
      const value = shell?.accountSessionStorage?.getItem?.(sessionKey);
      shellSession = typeof value === "string" && value !== "" ? value : null;
    } catch {
      shellSession = null;
    }
    return {
      token: window.localStorage.getItem(tokenKey),
      localSession: window.localStorage.getItem(sessionKey),
      shellSession,
    };
  }, { tokenKey: TOKEN_KEY, sessionKey: SESSION_KEY });
}

export function writeClientIdentity(page: Page, identity: ClientIdentity): Promise<void> {
  return page.evaluate(({ tokenKey, sessionKey, snapshot }) => {
    const shell = (window as unknown as {
      sdShell?: { accountSessionStorage?: { setItem?: (key: string, value: string) => void; removeItem?: (key: string) => void } };
    }).sdShell;
    if (snapshot.token === null) window.localStorage.removeItem(tokenKey);
    else window.localStorage.setItem(tokenKey, snapshot.token);
    if (snapshot.localSession === null) window.localStorage.removeItem(sessionKey);
    else window.localStorage.setItem(sessionKey, snapshot.localSession);
    try {
      if (snapshot.shellSession === null) shell?.accountSessionStorage?.removeItem?.(sessionKey);
      else shell?.accountSessionStorage?.setItem?.(sessionKey, snapshot.shellSession);
    } catch {
      // A build without the safeStorage bridge only has localStorage.
    }
  }, { tokenKey: TOKEN_KEY, sessionKey: SESSION_KEY, snapshot: identity });
}

export function accountSessionFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    userId: `user-${randomSuffix()}`,
    openId: `open-${randomSuffix()}`,
    displayName: "Dedup Tester",
    email: "dedup@example.test",
    accessToken: `old-access-${randomSuffix()}`,
    refreshToken: `old-refresh-${randomSuffix()}`,
    accessExpiresAt: now + 3_600_000,
    balanceCredits: 42,
    createdAt: now - 86_400_000,
    isNewUser: false,
    ...overrides,
  };
}

/** Replace the shell folder picker so NewProjectDialog can be driven deterministically. */
export async function stubProjectFolderPicker(page: Page, pickedPath: string | null): Promise<void> {
  await page.evaluate((picked) => {
    const target = window as unknown as { sdShell?: Record<string, unknown> };
    const original = target.sdShell ?? {};
    const projectFolders = {
      ...((original.projectFolders as Record<string, unknown> | undefined) ?? {}),
      pick: async () => (picked === null ? null : { path: picked }),
      open: async () => ({ ok: true }),
    };
    const next = { ...original, projectFolders };
    try {
      Object.defineProperty(target, "sdShell", { configurable: true, value: next });
    } catch {
      original.projectFolders = projectFolders;
    }
  }, pickedPath);
}
