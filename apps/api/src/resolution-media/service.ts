import { createHash, randomUUID } from "node:crypto";
import type { EvidenceUploadDTO, ResolutionContext } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { dbNow, type IdentityContext, type OperationContext } from "../checkout/locks.js";
import { disputePreflight, lockResolution, resolutionIdentity } from "../resolution/locks.js";
import { assertNotFuture, statusConflict } from "../resolution/state.js";
import { assertEvidenceOpen } from "../returns/state.js";
import { normalizeImage, type ImageContentType } from "../media/images.js";
import { readStoredImage, removeCandidate, writeCandidate } from "../media/storage.js";

export type EvidenceUploadContext = Exclude<ResolutionContext, "ADMIN">;
const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Спір або зображення не знайдено.");
const STAGING_WINDOW_MS = 15 * 60 * 1000;
const MAX_STAGED = 30;
export const evidenceImagePath = (scope: ResolutionContext, disputeId: string, uploadId: string) =>
  `${scope === "BUYER" ? "" : scope === "SELLER" ? "/seller" : "/admin"}/disputes/${disputeId}/uploads/${uploadId}`;

/** Pre-body authorization deliberately does not inspect mutable dispute status. */
export async function preflightEvidenceUpload(context: IdentityContext, disputeId: string, scope: EvidenceUploadContext) {
  return disputePreflight(context, disputeId, scope);
}

export async function uploadEvidenceImage(context: OperationContext, disputeId: string, scope: EvidenceUploadContext,
  input: Buffer, contentType: ImageContentType) {
  const orderId = await preflightEvidenceUpload(context, disputeId, scope);
  const originalSha256 = createHash("sha256").update(input).digest("hex");
  const image = await normalizeImage(input, contentType);
  const id = randomUUID(), storageKey = `${id}.webp`;
  await writeCandidate(storageKey, image.bytes);
  let outcomeKnown = false;
  try {
    const result = await runIdempotentOperation({ actorUserId: context.actorId, scope: `DISPUTE_UPLOAD_${scope}`,
      key: context.key, payload: { disputeId, scope, originalSha256, contentType }, requestId: context.requestId,
      execute: async tx => {
        const { order } = await lockResolution(tx, context, orderId, scope);
        const { dispute } = assertEvidenceOpen(order);
        if (dispute.id !== disputeId) throw statusConflict();
        const now = await dbNow(tx); assertNotFuture(order, now);
        const staged = await tx.uploadedFile.count({ where: {
          disputeId, ownerUserId: context.actorId, purpose: "DISPUTE_EVIDENCE", deletedAt: null,
          createdAt: { gte: new Date(now.getTime() - STAGING_WINDOW_MS) }, disputeEvidence: null,
        } });
        if (staged >= MAX_STAGED) throw new ApiError(409, "UPLOAD_LIMIT_REACHED",
          "За останні 15 хвилин ви завантажили 30 невикористаних фото для цього спору. Додайте їх до доказів або зачекайте.");
        await resolutionIdentity(tx, context, scope);
        const upload = await tx.uploadedFile.create({ data: {
          id, ownerUserId: context.actorId, productId: null, disputeId, purpose: "DISPUTE_EVIDENCE", storageKey,
          mimeType: image.mimeType, sizeBytes: image.sizeBytes, width: image.width, height: image.height,
          sha256: image.sha256, createdAt: now,
        } });
        const body: EvidenceUploadDTO = { uploadId: upload.id, previewPath: evidenceImagePath(scope, disputeId, upload.id),
          contentType: "image/webp", byteSize: upload.sizeBytes, width: upload.width, height: upload.height };
        // Staging is not evidence submission: no dispute version or notification changes.
        return { status: 201, body: { data: body } };
      } });
    outcomeKnown = true;
    return result;
  } finally {
    // Retain a candidate after an unknown commit. A different replay candidate can
    // be removed only after a known result AND proof that its own row is absent.
    if (outcomeKnown) {
      try {
        const accepted = await db.uploadedFile.findUnique({ where: { id }, select: { id: true } });
        if (!accepted) await removeCandidate(storageKey);
      } catch { /* Preserve the candidate for explicit reconciliation. */ }
    }
  }
}

export async function readEvidenceImage(context: IdentityContext, disputeId: string, uploadId: string, scope: ResolutionContext) {
  const file = await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await resolutionIdentity(tx, context, scope);
    const upload = await tx.uploadedFile.findFirst({ where: {
      id: uploadId, disputeId, purpose: "DISPUTE_EVIDENCE", deletedAt: null,
    }, include: { disputeEvidence: true, dispute: { include: {
      storeOrder: { select: { id: true, buyerId: true, storeId: true, checkoutOrder: { select: { paidAt: true } }, store: { select: { ownerId: true } } } },
    } } } });
    const dispute = upload?.dispute, order = dispute?.storeOrder;
    if (!upload || !dispute || !order || upload.productId !== null || order.checkoutOrder.paidAt === null
      || dispute.buyerId !== order.buyerId || dispute.storeId !== order.storeId || dispute.openedByUserId !== order.buyerId
      || (scope === "BUYER" && order.buyerId !== context.actorId)
      || (scope === "SELLER" && order.store.ownerId !== context.actorId)) throw missing();
    const evidence = upload.disputeEvidence;
    if (evidence) {
      if (evidence.disputeId !== disputeId || evidence.uploadedByUserId !== upload.ownerUserId
        || evidence.storageKey !== upload.storageKey || evidence.imageUrl !== null) throw missing();
    } else if (upload.ownerUserId !== context.actorId) throw missing();
    return { storageKey: upload.storageKey, sizeBytes: upload.sizeBytes };
  }, { isolationLevel: "RepeatableRead", maxWait: 2000, timeout: 10000 });
  // Filesystem IO happens only after the private authorization snapshot finishes.
  return readStoredImage(file.storageKey, file.sizeBytes);
}
