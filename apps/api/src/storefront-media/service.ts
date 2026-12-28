import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { collectionMediaHasVisibleProductsStatement } from "../catalog/query.js";
import { normalizeImage, type ImageContentType } from "../media/images.js";
import { readStoredImage, removeCandidate, writeCandidate } from "../media/storage.js";

const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Магазин або зображення не знайдено.");
const inactive = () => new ApiError(403, "STORE_NOT_ACTIVE", "Зображення оформлення доступні власнику активного магазину.");
const blocked = () => new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");

export async function preflightStorefrontUpload(actorId: string): Promise<string> {
  const store = await db.store.findUnique({ where: { ownerId: actorId }, select: { id: true, status: true, owner: { select: { status: true } } } });
  if (!store) throw missing();
  if (store.owner.status !== "ACTIVE") throw blocked();
  if (store.status !== "ACTIVE") throw inactive();
  return store.id;
}

async function lockTarget(tx: Prisma.TransactionClient, actorId: string, storeId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId}::uuid FOR NO KEY UPDATE`;
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { status: true } });
  if (!actor || actor.status !== "ACTIVE") throw blocked();
  await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${storeId}::uuid FOR UPDATE`;
  const store = await tx.store.findUnique({ where: { id: storeId }, select: { ownerId: true, status: true, logoUrl: true } });
  if (!store || store.ownerId !== actorId) throw missing();
  if (store.status !== "ACTIVE") throw inactive();
  return store;
}

export async function uploadStorefrontImage(actorId: string, input: Buffer, contentType: ImageContentType, key: string, requestId: string) {
  const storeId = await preflightStorefrontUpload(actorId);
  const originalSha256 = createHash("sha256").update(input).digest("hex");
  // Decoding and file IO occur outside the short idempotent business transaction.
  const image = await normalizeImage(input, contentType);
  const id = randomUUID(), storageKey = `${id}.webp`;
  await writeCandidate(storageKey, image.bytes);
  let outcomeKnown = false;
  try {
    const result = await runIdempotentOperation({ actorUserId: actorId, scope: "STOREFRONT_IMAGE_UPLOAD", key,
      payload: { storeId, originalSha256, contentType }, requestId,
      execute: async tx => {
        const store = await lockTarget(tx, actorId, storeId);
        const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
        // A current, canonical owned logo is already attached. Arbitrary legacy URLs do not reduce the quota.
        const logoId = /^\/api\/v1\/store-media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(store.logoUrl ?? "")?.[1];
        const staged = await tx.storefrontMedia.count({ where: { storeId, deletedAt: null,
          ...(logoId ? { id: { not: logoId } } : {}),
          createdAt: { gte: new Date(clock!.now.getTime() - 15 * 60 * 1000) }, collections: { none: {} }, designReferences: { none: {} } } });
        if (staged >= 30) throw new ApiError(409, "UPLOAD_LIMIT_REACHED", "За останні 15 хвилин завантажено 30 невикористаних зображень оформлення. Використайте їх або зачекайте до 15 хвилин.");
        const upload = await tx.storefrontMedia.create({ data: { id, storeId, ownerUserId: actorId, storageKey,
          mimeType: image.mimeType, sizeBytes: image.sizeBytes, width: image.width, height: image.height, sha256: image.sha256 } });
        return { status: 201, body: { data: { upload: { id: upload.id, previewPath: `/store-media/${upload.id}/private`,
          contentType: upload.mimeType, byteSize: upload.sizeBytes, width: upload.width, height: upload.height } } } };
      } });
    outcomeKnown = true;
    return result;
  } finally {
    // A missing acknowledgement is not proof of rollback. Retain unknown candidates.
    if (outcomeKnown) {
      try {
        if (!await db.storefrontMedia.findUnique({ where: { id }, select: { id: true } })) await removeCandidate(storageKey);
      } catch { /* Retain until explicit reconciliation can prove this blob unused. */ }
    }
  }
}

export async function readStorefrontImage(id: string, privateActorId?: string): Promise<Buffer> {
  const asset = await db.$transaction(async tx => {
    const row = await tx.storefrontMedia.findFirst({ where: { id, deletedAt: null }, include: {
      store: { select: { id: true, ownerId: true, status: true, logoUrl: true, activePublishedDesignId: true, owner: { select: { status: true } } } },
    } });
    if (!row) throw missing();
    if (privateActorId) {
      if (row.store.ownerId !== privateActorId || row.ownerUserId !== privateActorId) throw missing();
      if (row.store.owner.status !== "ACTIVE") throw blocked();
      if (row.store.status !== "ACTIVE") throw inactive();
    } else {
      if (row.store.status !== "ACTIVE" || row.store.owner.status !== "ACTIVE" || row.ownerUserId !== row.store.ownerId) throw missing();
      const currentLogo = row.store.logoUrl === `/api/v1/store-media/${row.id}`;
      const publishedReference = !currentLogo && row.store.activePublishedDesignId ? await tx.storeDesignMedia.findFirst({ where: {
        mediaId: id, designVersionId: row.store.activePublishedDesignId, isPublic: true,
        designVersion: { storeId: row.storeId, status: "PUBLISHED" },
      }, select: { mediaId: true } }) : null;
      if (!currentLogo && !publishedReference) {
        const [scope] = await tx.$queryRaw<{ visible: boolean }[]>(collectionMediaHasVisibleProductsStatement(row.storeId, id));
        if (!scope?.visible) throw missing();
      }
    }
    return { storageKey: row.storageKey, sizeBytes: row.sizeBytes };
  }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 30000 });
  return readStoredImage(asset.storageKey, asset.sizeBytes);
}
