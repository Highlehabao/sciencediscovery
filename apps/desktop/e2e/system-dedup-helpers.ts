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
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, type InstalledProduct } from "./installed-fixture.js";

export type MockRequest = {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};
export type MockReply = { status?: number; headers?: Record<string, string>; body?: string };
export type MockHandler = (request: MockRequest) => MockReply | Promise<MockReply>;
export type LoopbackMock = {
  baseUrl: string;
  httpsBaseUrl: string;
  origin: string;
  requests: MockRequest[];
  setHandler: (handler: MockHandler) => void;
  close: () => Promise<void>;
};

// Self-signed loopback certificate for redirecting the packaged build's HTTPS account
// service calls to the local double. The test fixture launches the app with
// --ignore-certificate-errors so this test-only CA is accepted.
const MOCK_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCgUb9S3HVLNKUe
jb2dytBIJm7hGkJ9EETg9ftkabJc0Sfbxzl/00qV8puxhnmH6cige4JcsF3HvPuC
1hhGag8RXXmfAYiagF2XjZlTcQsyVaDHaC8awezVHOluMDQj8BiRQh4mEV5G5k8I
vg5IiH8GDhIoW6eXrZqom66rJZDBUJN0LNIDohOmva1n4Xzs5SSrJ1j14PA4rEOs
6jkMHbuZGQwi30Vuc10ldeLAHx51oVQ+N1BnF7HxCMJS8xZerTzlIk9CRZuPn4SK
0ZVqnBuyIRPvdSLqDTszX6CwfigRB/KUjwzYNZlfv5QOKI4yFqYD4lsoAHKSQXcU
7diN4mx7AgMBAAECggEAHRzbLnPkROTpezPoFAhpbEC2b+Ax5L4Yk/V3UlOzVRGS
OGHkOicnazVkOoed+CVnDmV/Vc+dKBFUZvzz6Y2G8PNVi59erBfVZxkKl9F2ZAyS
psNvkl9W35hhd2X/gesuuuoTyXvr79oQzhidRWSsFHBnsbZ7J5sZ87ZZsLCgqcnr
VOzf2vCZq9VHzsvggLPyOhyjxJ/18Kj/Yu0ZrOQ6AlET+TJVCA/9MR9g0JxXIKcg
5vC56WxUnW0STViX9tR9JRvl6vwOSDHNsk3b1ZOyyqmPKcozA3eP+yhL9a5HFgG6
OlLn8A3lX+CUAl82MGmnfGPhxbm9uwj9K2AJCEUfOQKBgQDXh51uuKW/tNC4FnsW
h0aS542Oj4rl8zWUulsTxAP9mLehJYOVOybo/Hp2Du12StnrOfvuRncgjfVSHW0Q
oDpdS3NjY9CfjM+CuoXyYlP0ilyFsRhAs/A589/u/lS8NWlsviATueygjW1ndwlN
4/u3q1iktx5HSHLTBz99aWj31QKBgQC+bDNkEkB7g/wnEh88X7c+aJHmFBWq7BDq
MJt62g2tQSBMarvms0QUoNP5oZLkLrA7LPA6Tsi/0ANrKqQshM/B8hH6XqlximSr
qRzDB/KeOzo+te79PHJUHRjZNjYjo9iCyDDCHbU0f1VWtaQiASSXcPdfB445YfhI
Bb07lF7LDwKBgERV2EGhw9O7la24WwBylZrAVe6MboKoESX9zCDBNm6yfA5Y4ZZw
Mc8PNhi2dO3bn6poMQuERgMJX23QrKLn2nl4EbbCkAP2VljhoNSP/oR7VgiBdOoW
4yTMwQR6mQ0vdiSnR25Ztb/V94klgcqzbTz309wtvyjkvJtSIfw2brSdAoGBALdf
rRGWPgBz9nONkQTry6POwYlGGCOT1yofCusAZyFL0RWlxzL/uPUAd4EyZilVCKLD
wMb1rX6Bi3k9BAJXF1bWjReE5zmOoyln3mm2Ep7rvEg9nVrCRfrYVmB+Qx6JHuu6
arHUN/bJFF4+50NTxHAN+jnKJdz+ikCZPkTMuYhjAoGBAJDkqjlGr2uDjujopUMn
lFS5HJnXX2bYesOvXQDp1ttrJzd/lb132b9kkMHIYUJvjJuVDeUDZZQIHe/Rh/ZH
GO9FgKGszeenmUj6YzLkEQwByTVqfE9/m4Pib/nhlNu2nc+rzPnpRxrBA7MKx/Ql
nuyerm8FhMfTUZzj1LpjDgJg
-----END PRIVATE KEY-----`;
const MOCK_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDGjCCAgKgAwIBAgIUHajnh5QbPSLzz5r+IvsF1/m4+1EwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIyNDE1MDM1MVoXDTI3MDEy
MzE1MDM1MVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAoFG/Utx1SzSlHo29ncrQSCZu4RpCfRBE4PX7ZGmyXNEn
28c5f9NKlfKbsYZ5h+nIoHuCXLBdx7z7gtYYRmoPEV15nwGImoBdl42ZU3ELMlWg
x2gvGsHs1RzpbjA0I/AYkUIeJhFeRuZPCL4OSIh/Bg4SKFunl62aqJuuqyWQwVCT
dCzSA6ITpr2tZ+F87OUkqydY9eDwOKxDrOo5DB27mRkMIt9FbnNdJXXiwB8edaFU
PjdQZxex8QjCUvMWXq085SJPQkWbj5+EitGVapwbsiET73Ui6g07M1+gsH4oEQfy
lI8M2DWZX7+UDiiOMhamA+JbKABykkF3FO3YjeJsewIDAQABo2QwYjAdBgNVHQ4E
FgQUYWnPAaD3yseOne3wFF3ful9UEbYwHwYDVR0jBBgwFoAUYWnPAaD3yseOne3w
FF3ful9UEbYwDwYDVR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMA0GCSqG
SIb3DQEBCwUAA4IBAQAALWiwelO2sWMRS7Agc8jFFJcPsGK3PQnfBVX8hnSmjqen
CKugTFO58zbi50ZUamAvyrHmZy9ConfDvowgglQo9pDXdK2eI05PpVYca1EudvVY
abEvoHiwcReDEDHJjNnmle62ZHr+NWkORC5f0vX5MoZjqjyKKruzj0mrf4KM9zV5
k2N0BJK9B6EwwNnWziIbZG5EWfw91+YUVKmadTnL7QSiF+60mzi4zaKOZY5z4x9v
m1+aETbQznHm8U3wZm5g8SWj2kWcPgwnX98TzeiIb2kOl+HcXx2paEIrDfRw2bLv
4itGdeYus5U+9wTHIP3anms6YkYf8CrDNAZMFrnM
-----END CERTIFICATE-----`;

/**
 * Playwright's synthetic route.fulfill in the Electron CDP session answers with
 * status 0, which the SPA's ApiClient treats as a failure. Routing the request
 * with route.continue to a real loopback server keeps a genuine 200 status.
 */
export async function startLoopbackMock(initialHandler: MockHandler): Promise<LoopbackMock> {
  let handler = initialHandler;
  const requests: MockRequest[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = typeof req.headers.origin === "string" && req.headers.origin !== "" ? req.headers.origin : "*";
    const cors: Record<string, string> = {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": typeof req.headers["access-control-request-headers"] === "string"
        ? req.headers["access-control-request-headers"]
        : "*",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const request: MockRequest = {
      method: req.method ?? "GET",
      path: parsed.pathname,
      query: parsed.search,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(request);
    try {
      const reply = await handler(request);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...cors,
        ...(reply.headers ?? {}),
      };
      res.writeHead(reply.status ?? 200, headers);
      res.end(reply.body ?? "");
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify({ error: String(error) }));
    }
  };
  const httpServer = createServer((req, res) => { void handle(req, res); });
  const httpsServer = createHttpsServer({ key: MOCK_TLS_KEY, cert: MOCK_TLS_CERT }, (req, res) => { void handle(req, res); });
  await Promise.all([
    new Promise<void>((done) => httpServer.listen(0, "127.0.0.1", done)),
    new Promise<void>((done) => httpsServer.listen(0, "127.0.0.1", done)),
  ]);
  const httpPort = (httpServer.address() as AddressInfo).port;
  const httpsPort = (httpsServer.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const httpsBaseUrl = `https://127.0.0.1:${httpsPort}`;
  return {
    baseUrl,
    httpsBaseUrl,
    origin: baseUrl,
    requests,
    setHandler: (next) => { handler = next; },
    close: async () => {
      httpServer.closeAllConnections();
      httpsServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((done) => httpServer.close(() => done())),
        new Promise<void>((done) => httpsServer.close(() => done())),
      ]);
    },
  };
}

/** Redirect matching requests to a loopback mock, preserving path, query, and protocol. */
export async function routePageToMock(page: Page, pattern: string | RegExp, mock: LoopbackMock): Promise<void> {
  await page.route(pattern, async (route) => {
    const original = new URL(route.request().url());
    const target = new URL(original.protocol === "https:" ? mock.httpsBaseUrl : mock.baseUrl);
    target.pathname = original.pathname;
    target.search = original.search;
    await route.continue({ url: target.toString() });
  });
}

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
  const { approvalMode, ...rest } = patch;
  await product.api(`/api/sessions/${sessionId}`, { title, ...rest }, "PATCH");
  if (approvalMode !== undefined) {
    // Main enforces that approvalMode is only changed in a dedicated request.
    await product.api(`/api/sessions/${sessionId}`, { approvalMode }, "PATCH");
  }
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
    const hasShell = Boolean(shell?.accountSessionStorage);
    return {
      token: window.localStorage.getItem(tokenKey),
      localSession: hasShell ? null : window.localStorage.getItem(sessionKey),
      shellSession: hasShell ? shellSession : null,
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
    const hasShell = Boolean(shell?.accountSessionStorage);
    const sessionValue = snapshot.shellSession ?? snapshot.localSession;
    // Only the active storage is authoritative; keeping a stale localStorage copy would
    // survive a shell-owned clearSession() call.
    window.localStorage.removeItem(sessionKey);
    try {
      if (!hasShell) {
        if (sessionValue !== null) window.localStorage.setItem(sessionKey, sessionValue);
      } else if (sessionValue === null) {
        shell?.accountSessionStorage?.removeItem?.(sessionKey);
      } else {
        shell?.accountSessionStorage?.setItem?.(sessionKey, sessionValue);
      }
    } catch {
      // A build without the safeStorage bridge only has localStorage.
    }
  }, { tokenKey: TOKEN_KEY, sessionKey: SESSION_KEY, snapshot: identity });
}

export function accountSessionFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    userId: 1001,
    openId: `open-${randomSuffix()}`,
    displayName: "Dedup Tester",
    email: "dedup@example.test",
    accessToken: `old-access-${randomSuffix()}`,
    refreshToken: `old-refresh-${randomSuffix()}`,
    accessExpiresAt: new Date(now + 3_600_000).toISOString(),
    balanceCredits: 42,
    createdAt: new Date(now - 86_400_000).toISOString(),
    isNewUser: false,
    ...overrides,
  };
}

/** Dismiss the first-run guide overlay if a relaunched app re-opened it. */
export async function dismissFirstRunGuide(page: Page): Promise<void> {
  // The guide is scheduled ~400 ms after boot, so a check right after reload
  // can race it. Wait briefly for it to either appear or stay absent.
  await page.waitForTimeout(800);
  const guide = page.getByRole("dialog", { name: /新手引导|First-run guide|Welcome/i }).first();
  if (await guide.isVisible().catch(() => false)) {
    const skip = guide.getByRole("button", { name: /跳过|Skip/i }).first();
    if (await skip.isVisible().catch(() => false)) {
      await skip.click();
      await expect(guide).toHaveCount(0, { timeout: 10_000 }).catch(() => undefined);
    }
  }
}

/**
 * Replace the shell folder picker so NewProjectDialog can be driven deterministically.
 * Returns false when the installed shell's contextBridge object is frozen and the
 * native picker cannot be replaced (calling it would open a real OS dialog).
 */
export async function stubProjectFolderPicker(page: Page, pickedPath: string | null): Promise<boolean> {
  return page.evaluate((picked) => {
    const target = window as unknown as { sdShell?: Record<string, unknown> };
    const original = target.sdShell;
    if (original === undefined) return false;
    const pick = async () => (picked === null ? null : { path: picked });
    const projectFolders = { ...((original.projectFolders as Record<string, unknown> | undefined) ?? {}), pick, open: async () => ({ ok: true }) };
    try {
      Object.defineProperty(target, "sdShell", { configurable: true, value: { ...original, projectFolders } });
      return (target.sdShell?.projectFolders as { pick?: unknown } | undefined)?.pick === pick;
    } catch {
      try {
        original.projectFolders = projectFolders;
        return (original.projectFolders as { pick?: unknown } | undefined)?.pick === pick;
      } catch {
        return false;
      }
    }
  }, pickedPath);
}
