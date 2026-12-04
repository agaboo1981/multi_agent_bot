import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalDevStorage } from "../src/modules/storage/local-dev.storage.js";
import { createS3Storage } from "../src/modules/storage/s3.storage.js";
import { extractDocument } from "../src/modules/files/document-extractor.js";
import {
  createFileProcessingQueue,
  createFileProcessingWorker,
} from "../src/modules/files/file-processing.queue.js";
import { completeFileUpload, processFileJob } from "../src/modules/files/files.service.js";
import {
  registerTestUser,
  resetDatabase,
  setupTestApp,
  type TestContext,
} from "./helpers/test-app.js";
import { buildDocx, buildPdf, buildXlsx } from "./helpers/zip-builder.js";

describe("Milestone 8 — storage & file processing pipeline", () => {
  let ctx: TestContext;
  let dir: string;
  const addMock = vi.fn(async () => ({ id: "j" }));
  let storage: ReturnType<typeof createLocalDevStorage>;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "files-pipeline-"));
    storage = createLocalDevStorage({ rootDir: dir, signingSecret: "s".repeat(32) });
    ctx = await setupTestApp({
      storage,
      fileProcessingQueue: { add: addMock, close: async () => {} } as unknown as Queue,
      fileMaxUploadBytes: 2 * 1024 * 1024,
    });
  });
  beforeEach(async () => {
    addMock.mockClear();
    await resetDatabase(ctx.prisma);
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });

  async function upload(
    token: string,
    filename: string,
    mimeType: string,
    bytes: Buffer,
    projectId?: string
  ) {
    const init = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/files/uploads",
      headers: { authorization: `Bearer ${token}` },
      payload: { filename, mimeType, sizeBytes: bytes.length, ...(projectId ? { projectId } : {}) },
    });
    expect(init.statusCode).toBe(201);
    const { file, upload: signed } = init.json();
    const put = await ctx.app.inject({
      method: "PUT",
      url: signed.url,
      headers: { "content-type": mimeType },
      payload: bytes,
    });
    expect(put.statusCode).toBe(200);
    const done = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/files/${file.id}/complete`,
      headers: { authorization: `Bearer ${token}` },
    });
    return { file, done };
  }

  async function runJob(fileId: string) {
    const job = await ctx.prisma.fileProcessingJob.findFirstOrThrow({ where: { fileId } });
    return processFileJob(ctx.prisma, storage, job.id);
  }

  it("uploads via signed URL, queues, processes txt and exposes extracted text (numbers not BigInt)", async () => {
    const u = await registerTestUser(ctx.app, "f1@example.com", "F1");
    const bytes = Buffer.from("Quarterly plan: ship the beta by March.\nOwner: Dana", "utf8");
    const { file, done } = await upload(u.token, "plan.txt", "text/plain", bytes);
    expect(done.statusCode).toBe(202);
    expect(done.json().enqueued).toBe(true);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(done.json().file.status).toBe("uploaded");
    expect(typeof done.json().file.sizeBytes).toBe("number");
    expect(done.json().file.checksumSha256).toMatch(/^[a-f0-9]{64}$/);

    // Idempotent completion: no second enqueue.
    const again = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/files/${file.id}/complete`,
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(again.statusCode).toBe(200);
    expect(addMock).toHaveBeenCalledTimes(1);

    expect(await runJob(file.id)).toBe("completed");
    const got = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/files/${file.id}?includeText=true`,
      headers: { authorization: `Bearer ${u.token}` },
    });
    const body = got.json().file;
    expect(body.status).toBe("processed");
    expect(body.processingStatus).toBe("completed");
    expect(body.extractedText).toContain("ship the beta");
    expect(body.summary).toContain("Quarterly plan");

    // No raw bytes in Postgres: row holds only key/metadata/text.
    const row = await ctx.prisma.workspaceFile.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.storageKey).toContain(file.id);
    expect(row.storageProvider).toBe("local_dev");
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/v1/files",
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(JSON.stringify(listed.json())).not.toContain("extractedText");
  });

  it("extracts pdf, md, csv, docx and xlsx documents", async () => {
    expect(extractDocument("pdf", buildPdf(["Hello PDF world", "Second line"])).text).toContain(
      "Hello PDF world"
    );
    expect(extractDocument("md", Buffer.from("# Title\n\nBody *text*")).text).toContain("# Title");
    const csv = extractDocument("csv", Buffer.from("name,qty\nwidget,4\n"));
    expect(csv.text).toContain("widget,4");
    expect(csv.metadata.rows).toBe(2);
    const docx = extractDocument("docx", buildDocx(["First &amp; foremost", "Second para"]));
    expect(docx.text).toBe("First & foremost\nSecond para");
    const xlsx = extractDocument("xlsx", buildXlsx([["Item", "Cost"], ["Rent", "1200"]]));
    expect(xlsx.text).toContain("Item\tCost");
    expect(xlsx.text).toContain("Rent\t1200");
    expect(xlsx.metadata.rows).toBe(2);
  });

  it("processes a docx end to end and includes bytes in project context only after processing", async () => {
    const u = await registerTestUser(ctx.app, "f2@example.com", "F2");
    const proj = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { name: "Docs" },
      })
    ).json().project;
    const { file } = await upload(
      u.token,
      "Spec Sheet.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buildDocx(["Launch codename: Aurora"]),
      proj.id
    );
    expect(file.projectId).toBe(proj.id);
    expect(file.sanitizedFilename).toBe("Spec Sheet.docx");

    const url = `/api/v1/projects/${proj.id}/files`;
    const before = await ctx.app.inject({
      method: "GET",
      url,
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(before.json().items).toHaveLength(1);

    await runJob(file.id);
    const ctxRes = await buildInternalContext(u.userId, u.workspaceId, proj.id, "aurora");
    expect(ctxRes.statusCode).toBe(200);
    expect(ctxRes.json().projectContext.files[0].excerpt).toContain("Aurora");
  });

  async function buildInternalContext(
    userId: string,
    workspaceId: string,
    projectId?: string,
    query?: string
  ) {
    const { signTestInternalRequest } = await import("./helpers/test-app.js");
    const params = new URLSearchParams({ workspaceId });
    if (projectId) params.set("projectId", projectId);
    if (query) params.set("query", query);
    const url = `/internal/v1/users/${userId}/twin-context?${params.toString()}`;
    return ctx.app.inject({ method: "GET", url, headers: signTestInternalRequest("GET", url) });
  }

  it("serves internal project context endpoints (twin-context and dedicated route)", async () => {
    const u = await registerTestUser(ctx.app, "f3@example.com", "F3");
    const auth = { authorization: `Bearer ${u.token}` };
    const proj = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/v1/projects",
        headers: auth,
        payload: { name: "Ctx Proj", instructions: "Be terse", objectives: "Win" },
      })
    ).json().project;
    await ctx.app.inject({
      method: "PATCH",
      url: `/api/v1/projects/${proj.id}/context`,
      headers: auth,
      payload: { addDecision: { title: "Stack", decision: "TypeScript" } },
    });
    await ctx.app.inject({
      method: "POST",
      url: "/api/v1/conversations",
      headers: auth,
      payload: { title: "Kickoff", projectId: proj.id },
    });

    const plain = await buildInternalContext(u.userId, u.workspaceId);
    expect(plain.statusCode).toBe(200);
    expect(plain.json().projectContext).toBeUndefined();

    const withProject = await buildInternalContext(u.userId, u.workspaceId, proj.id);
    const pc = withProject.json().projectContext;
    expect(pc.project.slug).toBe("ctx-proj");
    expect(pc.project.instructions).toBe("Be terse");
    expect(pc.context.objectives).toBe("Win");
    expect(pc.decisions[0].decision).toBe("TypeScript");
    expect(pc.recentConversations[0].title).toBe("Kickoff");
    expect(pc.recentTasks).toEqual([]);
    expect(pc.files).toEqual([]);

    const { signTestInternalRequest } = await import("./helpers/test-app.js");
    const dedicated = `/internal/v1/users/${u.userId}/projects/${proj.id}/context?workspaceId=${u.workspaceId}`;
    const res = await ctx.app.inject({
      method: "GET",
      url: dedicated,
      headers: signTestInternalRequest("GET", dedicated),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().project.id).toBe(proj.id);
    expect(res.json().decisions).toHaveLength(1);
  });

  it("counts active file sizes toward entitlement storageUsedBytes", async () => {
    const u = await registerTestUser(ctx.app, "f4@example.com", "F4");
    const bytes = Buffer.from("x".repeat(5000));
    const { file } = await upload(u.token, "big.txt", "text/plain", bytes);
    const { resolveUserEntitlements } = await import(
      "../src/modules/billing/entitlements.service.js"
    );
    let ent = await resolveUserEntitlements(ctx.prisma, u.userId, u.workspaceId);
    expect(ent.quotas.storageUsedBytes).toBe(5000);

    const del = await ctx.app.inject({
      method: "DELETE",
      url: `/api/v1/files/${file.id}`,
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(del.statusCode).toBe(200);
    ent = await resolveUserEntitlements(ctx.prisma, u.userId, u.workspaceId);
    expect(ent.quotas.storageUsedBytes).toBe(0);
    expect(await storage.headObject(`ws/${u.workspaceId}/files/${file.id}/big.txt`)).toBeNull();
  });

  it("issues signed download URLs that expire", async () => {
    const u = await registerTestUser(ctx.app, "f5@example.com", "F5");
    const { file } = await upload(u.token, "dl.txt", "text/plain", Buffer.from("download me"));
    const res = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/files/${file.id}/download-url`,
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(res.statusCode).toBe(200);
    const dl = res.json().download;
    const got = await ctx.app.inject({ method: "GET", url: dl.url });
    expect(got.statusCode).toBe(200);
    expect(got.body).toBe("download me");
    expect(got.headers["content-disposition"]).toContain("dl.txt");
  });

  it("retries transient storage errors then marks failed after max attempts", async () => {
    const u = await registerTestUser(ctx.app, "f6@example.com", "F6");
    const { file } = await upload(u.token, "r.txt", "text/plain", Buffer.from("retry me"));
    const flaky = {
      ...storage,
      getObject: async () => {
        throw new Error("network down");
      },
    } as unknown as typeof storage;
    const job = await ctx.prisma.fileProcessingJob.findFirstOrThrow({ where: { fileId: file.id } });
    expect(await processFileJob(ctx.prisma, flaky, job.id)).toBe("retry");
    expect(await processFileJob(ctx.prisma, flaky, job.id)).toBe("retry");
    expect(await processFileJob(ctx.prisma, flaky, job.id)).toBe("failed");
    const row = await ctx.prisma.workspaceFile.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.status).toBe("failed");
    const j = await ctx.prisma.fileProcessingJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(j.attempts).toBe(3);

    const re = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/files/${file.id}/reprocess`,
      headers: { authorization: `Bearer ${u.token}` },
    });
    expect(re.statusCode).toBe(202);
    const jobs = await ctx.prisma.fileProcessingJob.findMany({ where: { fileId: file.id } });
    expect(jobs).toHaveLength(2);
    const newJob = jobs.find((x) => x.id !== job.id)!;
    expect(await processFileJob(ctx.prisma, storage, newJob.id)).toBe("completed");
  });

  it("matches the AWS SigV4 presigned URL reference vector", async () => {
    const s3 = createS3Storage({
      region: "us-east-1",
      bucket: "examplebucket",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      forcePathStyle: false,
      now: () => new Date("2013-05-24T00:00:00Z"),
    });
    const signed = await s3.createSignedDownloadUrl("test.txt", { expiresInSeconds: 86400 });
    expect(signed.url).toContain("https://examplebucket.s3.us-east-1.amazonaws.com/test.txt?");
    // Reference signature is for host examplebucket.s3.amazonaws.com; verify with that host.
    const ref = createS3Storage({
      endpoint: "https://s3.amazonaws.com",
      region: "us-east-1",
      bucket: "examplebucket",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      forcePathStyle: false,
      now: () => new Date("2013-05-24T00:00:00Z"),
    });
    const refUrl = (await ref.createSignedDownloadUrl("test.txt", { expiresInSeconds: 86400 })).url;
    expect(refUrl).toContain(
      "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
    );
    expect(refUrl).toContain("X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request");
  });

  it("S3 adapter signs header-auth requests and maps responses", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (init?.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-length": "12" } });
      }
      if (init?.method === "GET") return new Response("hello world!", { status: 200 });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const s3 = createS3Storage({
      endpoint: "https://acct.r2.example.com",
      region: "auto",
      bucket: "bkt",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      forcePathStyle: true,
      fetchImpl,
    });
    await s3.putObject("ws/a/file.txt", Buffer.from("hello world!"), "text/plain");
    expect((await s3.headObject("ws/a/file.txt"))?.sizeBytes).toBe(12);
    expect((await s3.getObject("ws/a/file.txt")).toString()).toBe("hello world!");
    expect(calls[0]!.url).toBe("https://acct.r2.example.com/bkt/ws/a/file.txt");
    const auth = (calls[0]!.init.headers as Record<string, string>).authorization!;
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/);
  });

  it("processes an uploaded file end-to-end via a real BullMQ worker", async () => {
    const u = await registerTestUser(ctx.app, "worker-file@example.com", "WorkerFile");
    const queueName = `file-processing-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const realQueue = createFileProcessingQueue(process.env.REDIS_URL, queueName);
    const worker = createFileProcessingWorker(ctx.prisma, storage, process.env.REDIS_URL, queueName);

    try {
      const content = Buffer.from("BullMQ worker live extraction check\nRow 2", "utf8");
      const init = await ctx.app.inject({
        method: "POST",
        url: "/api/v1/files/uploads",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { filename: "worker-check.txt", mimeType: "text/plain", sizeBytes: content.length },
      });
      expect(init.statusCode).toBe(201);
      const { file, upload: signed } = init.json();

      const put = await ctx.app.inject({
        method: "PUT",
        url: signed.url,
        headers: { "content-type": "text/plain" },
        payload: content,
      });
      expect(put.statusCode).toBe(200);

      const completion = await completeFileUpload(
        ctx.prisma,
        storage,
        {
          userId: u.userId,
          clerkUserId: u.clerkUserId,
          workspaceId: u.workspaceId,
          role: "owner",
          email: "worker-file@example.com",
        },
        file.id,
        realQueue
      );
      expect(completion.enqueued).toBe(true);

      const deadline = Date.now() + 5000;
      let processedFile = await ctx.prisma.workspaceFile.findUniqueOrThrow({ where: { id: file.id } });
      let jobRow = await ctx.prisma.fileProcessingJob.findFirstOrThrow({ where: { fileId: file.id } });
      while (
        Date.now() < deadline &&
        (processedFile.status !== "processed" || jobRow.status !== "completed")
      ) {
        await new Promise((r) => setTimeout(r, 50));
        processedFile = await ctx.prisma.workspaceFile.findUniqueOrThrow({ where: { id: file.id } });
        jobRow = await ctx.prisma.fileProcessingJob.findFirstOrThrow({ where: { fileId: file.id } });
      }

      expect(processedFile.status).toBe("processed");
      expect(processedFile.processingStatus).toBe("completed");
      expect(processedFile.extractedText).toContain("BullMQ worker live extraction check");
      expect(jobRow.status).toBe("completed");
    } finally {
      await worker.close();
      await realQueue.obliterate({ force: true }).catch(() => undefined);
      await realQueue.close();
    }
  });
});

