import { createHash, randomUUID } from "node:crypto";
import type { ChatUpload } from "@marketplace/shared";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { dbNow } from "../checkout/locks.js";
import { authorize, lockMutation, imageMaxBytes, sendAllowed, missing, type ChatContext } from "../chat/service.js";
import { normalizeImage, type ImageContentType } from "../media/images.js";
import { writeCandidate, removeCandidate, readStoredImage } from "../media/storage.js";
const dto = (u: { id: string; conversationId: string; sizeBytes: number; width: number; height: number }): ChatUpload => ({ uploadId: u.id, previewPath: `/conversations/${u.conversationId}/uploads/${u.id}`, contentType: "image/webp", byteSize: u.sizeBytes, width: u.width, height: u.height });
export async function uploadPreflight(context: ChatContext, conversationId: string) {
  // Membership only: a prior successful upload must remain replayable after a policy change.
  await db.$transaction(async tx => { await authorize(tx, context, conversationId); });
}
export async function upload(context: ChatContext, conversationId: string, key: string, input: Buffer, mime: ImageContentType) {
  const originalSha256 = createHash("sha256").update(input).digest("hex");
  const deduplicationKey = `chat-upload:${context.actorId}:${conversationId}:${key}`;
  const preflight = await db.$transaction(async tx => {
    const { conversation: c } = await authorize(tx, context, conversationId);
    const existing = await tx.chatUpload.findUnique({ where: { deduplicationKey } });
    if (existing) {
      if (existing.originalSha256 !== originalSha256 || existing.originalMime !== mime) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Цей ключ уже використано з іншим зображенням.");
      return { replay: dto(existing), cap: 0 };
    }
    if (!await sendAllowed(tx, c)) throw new ApiError(403, "CHAT_SEND_UNAVAILABLE", "Завантаження зараз недоступне.");
    return { replay: null, cap: await imageMaxBytes(tx) };
  });
  if (preflight.replay) return preflight.replay;
  const cap = preflight.cap;
  if (input.length > cap) throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Зображення перевищує дозволений розмір.");
  const normalized = await normalizeImage(input, mime);
  if (normalized.sizeBytes > cap) throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Зображення перевищує дозволений розмір.");
  const id = randomUUID(), storageKey = `${id}.webp`; await writeCandidate(storageKey, normalized.bytes);
  let outcomeKnown = false;
  try {
    const result = await db.$transaction(async tx => {
      const { conversation: c } = await lockMutation(tx, context, conversationId);
      const existing = await tx.chatUpload.findUnique({ where: { deduplicationKey } });
      if (existing) {
        if (existing.originalSha256 !== originalSha256 || existing.originalMime !== mime) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Цей ключ уже використано з іншим зображенням.");
        return dto(existing);
      }
      if (!await sendAllowed(tx, c)) throw new ApiError(403, "CHAT_SEND_UNAVAILABLE", "Завантаження зараз недоступне.");
      const limit = await imageMaxBytes(tx); if (input.length > limit || normalized.sizeBytes > limit) throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Зображення перевищує дозволений розмір.");
      const now = await dbNow(tx);
      const staged = await tx.chatUpload.count({ where: { conversationId, ownerUserId: context.actorId, deletedAt: null, attachment: null, createdAt: { gte: new Date(now.getTime() - 900000) } } });
      if (staged >= 30) throw new ApiError(409, "UPLOAD_LIMIT_REACHED", "За 15 хвилин дозволено 30 невикористаних зображень.");
      return dto(await tx.chatUpload.create({ data: { id, conversationId, ownerUserId: context.actorId, storageKey, mimeType: normalized.mimeType, sizeBytes: normalized.sizeBytes, width: normalized.width, height: normalized.height, sha256: normalized.sha256, originalSha256, originalMime: mime, deduplicationKey, createdAt: now } }));
    }, { timeout: 30000, maxWait: 10000 });
    outcomeKnown = true; return result;
  } catch (error) {
    // Business ApiError exits the callback before COMMIT: the transaction has rolled back.
    // Transport/database errors can hide an acknowledged COMMIT and remain unknown.
    if (error instanceof ApiError) outcomeKnown = true;
    throw error;
  } finally { if (outcomeKnown) { try { if (!await db.chatUpload.findUnique({ where: { id }, select: { id: true } })) await removeCandidate(storageKey); } catch { /* Unknown commit: retain for reconciliation. */ } } }
}
export async function readUpload(context: ChatContext, conversationId: string, uploadId: string) {
  const file = await db.$transaction(async tx => {
    const { scope } = await authorize(tx, context, conversationId);
    const u = await tx.chatUpload.findFirst({ where: { id: uploadId, conversationId, deletedAt: null }, include: { attachment: { include: { message: true } } } });
    if (!u || !u.attachment && (scope === "ADMIN" || u.ownerUserId !== context.actorId)) throw missing();
    if (u.attachment && (u.attachment.message.conversationId !== conversationId || u.attachment.message.senderUserId !== u.ownerUserId || u.attachment.storageKey !== u.storageKey)) throw missing();
    return { storageKey: u.storageKey, sizeBytes: u.sizeBytes };
  }, { isolationLevel: "RepeatableRead" });
  return readStoredImage(file.storageKey, file.sizeBytes);
}
