import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServiceTools } from "../src/server.js";

const VALID_PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(32, 0x20)]);

async function makeTempRoot() {
  const base = await realpath(os.tmpdir());
  return mkdtemp(path.join(base, "pdf-tool-attachments-"));
}

async function writePdf(filePath) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, VALID_PDF);
}

function stubExtract() {
  return async () => ({
    text: "stub text",
    pages: 1,
    truncated: false,
    invoiceFields: null,
  });
}

test("workspace path still works inside workspace root", async () => {
  const root = await makeTempRoot();
  try {
    const workspaceRoot = path.join(root, "workspace");
    const pdfPath = path.join(workspaceRoot, "invoice.pdf");
    await writePdf(pdfPath);
    const tools = await createServiceTools({
      workspaceRoot,
      attachmentsRoot: path.join(root, "attachments"),
      extractText: stubExtract(),
    });
    const result = await tools.extractPdfFromPath({ path: pdfPath });
    assert.equal(result.path, pdfPath);
    assert.equal(result.name, "invoice.pdf");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bare filename resolves under attachments root", async () => {
  const root = await makeTempRoot();
  try {
    const workspaceRoot = path.join(root, "workspace");
    const attachmentsRoot = path.join(root, "attachments");
    const pdfPath = path.join(attachmentsRoot, "abc123.pdf");
    await writePdf(pdfPath);
    const tools = await createServiceTools({
      workspaceRoot,
      attachmentsRoot,
      extractText: stubExtract(),
    });
    const result = await tools.extractPdfFromPath({ path: "abc123.pdf" });
    assert.equal(result.path, pdfPath);
    assert.equal(result.name, "abc123.pdf");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ATTACHMENTS_ROOT env wires attachments root when option omitted", async () => {
  const root = await makeTempRoot();
  const previous = process.env.ATTACHMENTS_ROOT;
  try {
    const workspaceRoot = path.join(root, "workspace");
    const attachmentsRoot = path.join(root, "attachments");
    const pdfPath = path.join(attachmentsRoot, "env.pdf");
    await writePdf(pdfPath);
    process.env.ATTACHMENTS_ROOT = attachmentsRoot;
    const tools = await createServiceTools({
      workspaceRoot,
      extractText: stubExtract(),
    });
    const result = await tools.extractPdfFromPath({ path: "env.pdf" });
    assert.equal(result.path, pdfPath);
  } finally {
    if (previous === undefined) delete process.env.ATTACHMENTS_ROOT;
    else process.env.ATTACHMENTS_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("relative traversal out of attachments root is rejected", async () => {
  const root = await makeTempRoot();
  try {
    const workspaceRoot = path.join(root, "workspace");
    const attachmentsRoot = path.join(root, "attachments");
    await writePdf(path.join(root, "secret.pdf"));
    const tools = await createServiceTools({
      workspaceRoot,
      attachmentsRoot,
      extractText: stubExtract(),
    });
    await assert.rejects(
      () => tools.extractPdfFromPath({ path: "../secret.pdf" }),
      (error) => error.status === 400 && /outside the workspace/i.test(error.message),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("symlink escaping attachments root is rejected", async () => {
  const root = await makeTempRoot();
  try {
    const workspaceRoot = path.join(root, "workspace");
    const attachmentsRoot = path.join(root, "attachments");
    const outsidePdf = path.join(root, "outside.pdf");
    await writePdf(outsidePdf);
    await mkdir(attachmentsRoot, { recursive: true });
    await symlink(outsidePdf, path.join(attachmentsRoot, "link.pdf"));
    const tools = await createServiceTools({
      workspaceRoot,
      attachmentsRoot,
      extractText: stubExtract(),
    });
    await assert.rejects(
      () => tools.extractPdfFromPath({ path: "link.pdf" }),
      (error) => error.status === 400 && /outside the workspace/i.test(error.message),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ATTACHMENTS_ROOT unset keeps workspace-only behavior", async () => {
  const root = await makeTempRoot();
  const previous = process.env.ATTACHMENTS_ROOT;
  try {
    delete process.env.ATTACHMENTS_ROOT;
    const workspaceRoot = path.join(root, "workspace");
    const outsidePdf = path.join(root, "outside.pdf");
    await writePdf(path.join(workspaceRoot, "inside.pdf"));
    await writePdf(outsidePdf);
    const tools = await createServiceTools({
      workspaceRoot,
      extractText: stubExtract(),
    });
    const result = await tools.extractPdfFromPath({
      path: path.join(workspaceRoot, "inside.pdf"),
    });
    assert.equal(result.name, "inside.pdf");
    await assert.rejects(
      () => tools.extractPdfFromPath({ path: outsidePdf }),
      (error) => error.status === 400 && /outside the workspace/i.test(error.message),
    );
  } finally {
    if (previous === undefined) delete process.env.ATTACHMENTS_ROOT;
    else process.env.ATTACHMENTS_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});
