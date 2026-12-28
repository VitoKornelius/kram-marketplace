import { createHash } from "node:crypto";
import type { ChatConversation, ChatMessage, ChatMessagePage, ChatScope, ChatSendInput, ChatSystemEvent } from "@marketplace/shared";
import { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { identity, lockIds, dbNow, type IdentityContext, type Tx } from "../checkout/locks.js";
import { projectCatalogInTx } from "../catalog/service.js";
import type { CatalogQuery } from "../catalog/types.js";
import { uuid } from "./validation.js";

export type ChatContext = IdentityContext & { requestId?: string; admin?: { reportId?: string; disputeId?: string } };
export const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Діалог або повідомлення не знайдено.");
export const chatInclude = { buyer: true, store: { include: { owner: true } }, readStates: { include: { lastReadMessage: true } } } satisfies Prisma.ConversationInclude;
export type Conversation = Prisma.ConversationGetPayload<{ include: typeof chatInclude }>;
const messageInclude = { attachments: { include: { upload: true }, orderBy: { position: "asc" as const } }, storeOrder: true } satisfies Prisma.MessageInclude;
type Message = Prisma.MessageGetPayload<{ include: typeof messageInclude }>;
const options = { maxWait: 10000, timeout: 30000 };
const publicQuery: CatalogQuery = { q: null, categoryId: null, storeId: null, collectionId: null, priceFromMinor: null, priceToMinor: null, inStock: false, sale: false, productRatingMin: null, storeRatingMin: null, sort: "newest", page: 1, attributes: [] };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function imageMaxBytes(tx: Pick<Tx, "platformSetting">): Promise<number> {
  const row = await tx.platformSetting.findUnique({ where: { key: "chatImageMaxBytes" } });
  if (!row) return 5242880;
  if (typeof row.value !== "number" || !Number.isInteger(row.value) || row.value < 1024 || row.value > 5242880)
    throw new ApiError(503, "CHAT_IMAGE_LIMIT_UNAVAILABLE", "Налаштування зображень тимчасово недоступне.");
  return row.value;
}
export async function authorize(tx: Tx, context: ChatContext, id: string): Promise<{ conversation: Conversation; scope: ChatScope | "ADMIN" }> {
  await identity(tx, context, false);
  const conversation = await tx.conversation.findUnique({ where: { id }, include: chatInclude });
  if (!conversation) throw missing();
  if (context.admin) {
    const actor = await tx.user.findUnique({ where: { id: context.actorId } });
    if (actor?.role !== "ADMIN" || actor.status !== "ACTIVE") throw missing();
    const { reportId, disputeId } = context.admin;
    if (!!reportId === !!disputeId) throw missing();
    const valid = reportId ? await tx.moderationReport.findFirst({ where: { id: reportId, targetType: "MESSAGE", message: { conversationId: id } }, select: { id: true } })
      : await tx.dispute.findFirst({ where: { id: disputeId!, buyerId: conversation.buyerId, storeId: conversation.storeId, openedByUserId: conversation.buyerId,
        storeOrder: { buyerId: conversation.buyerId, storeId: conversation.storeId, checkoutOrder: { paidAt: { not: null } } } }, select: { id: true } });
    if (!valid) throw missing();
    await tx.adminAuditLog.create({ data: { adminId: context.actorId, action: "CHAT_CONTEXT_READ", entityType: "CONVERSATION", entityId: id,
      reason: "Контекстний перегляд діалогу", requestId: context.requestId!, metadata: { conversationId: id, ...(reportId ? { reportId } : { disputeId: disputeId! }) } } });
    return { conversation, scope: "ADMIN" };
  }
  const scope = conversation.buyerId === context.actorId ? "BUYER" : conversation.store.ownerId === context.actorId ? "STORE" : null;
  if (!scope) throw missing();
  return { conversation, scope };
}
export async function sendAllowed(tx: Tx, c: Conversation, orderId?: string | null): Promise<boolean> {
  if (c.buyer.status === "ACTIVE" && c.store.status === "ACTIVE" && c.store.owner.status === "ACTIVE") return true;
  if (!["ACTIVE", "BLOCKED"].includes(c.buyer.status) || !["ACTIVE", "BLOCKED"].includes(c.store.owner.status) || !["ACTIVE", "BLOCKED"].includes(c.store.status)) return false;
  if (orderId === null) return false;
  return !!await tx.storeOrder.findFirst({ where: { ...(orderId ? { id: orderId } : {}), buyerId: c.buyerId, storeId: c.storeId, OR: [
    { status: { in: ["PAID", "CONFIRMED", "PROCESSING", "SHIPPED"] } },
    { dispute: { status: { in: ["OPEN", "UNDER_REVIEW"] } } },
    { dispute: { status: "RESOLVED", returnRequired: true }, status: { notIn: ["COMPLETED", "REFUNDED", "CANCELLED"] } },
    { returnRequest: { status: { in: ["REQUESTED", "APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"] } } },
  ] }, select: { id: true } });
}
export async function lockConversation(tx: Tx, id: string) { await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${id}::uuid FOR UPDATE`; }
export async function lockMutation(tx: Tx, context: ChatContext, id: string, productId: string | null = null) {
  const pre = await authorize(tx, context, id);
  if (pre.scope === "ADMIN") throw missing();
  await lockIds(tx, "User", [pre.conversation.buyerId, pre.conversation.store.ownerId], "NO KEY UPDATE");
  await lockIds(tx, "Store", [pre.conversation.storeId], "SHARE");
  if (productId) {
    await tx.$queryRaw`SELECT "id" FROM "Category" ORDER BY "id" FOR SHARE`;
    await lockIds(tx, "Product", [productId], "SHARE");
  }
  // Commerce mutation code locks Users first too; these locks stabilize obligations.
  await lockConversation(tx, id);
  return authorize(tx, context, id);
}
export function cursor(row: { id: string; conversationId: string; createdAt: Date }) {
  return Buffer.from(JSON.stringify({ v: 1, conversationId: row.conversationId, createdAt: row.createdAt.toISOString(), id: row.id })).toString("base64url");
}
async function decodeCursor(tx: Tx, value: string, conversationId: string) {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw Error();
    const p = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (p.v !== 1 || p.conversationId !== conversationId || typeof p.createdAt !== "string" || typeof p.id !== "string" || Object.keys(p).length !== 4) throw Error();
    const row = await tx.message.findFirst({ where: { id: uuid.parse(p.id), conversationId } });
    if (!row || row.createdAt.toISOString() !== p.createdAt || cursor(row) !== value) throw Error();
    return row;
  } catch { throw new ApiError(400, "INVALID_CURSOR", "Курсор історії недійсний."); }
}
function boundary(row: { createdAt: Date; id: string }, direction: "lt" | "gt"): Prisma.MessageWhereInput {
  return { OR: [{ createdAt: { [direction]: row.createdAt } }, { createdAt: row.createdAt, id: { [direction]: row.id } }] };
}
async function unread(tx: Tx, c: Conversation, scope: ChatScope) {
  const last = c.readStates.find(r => r.readerType === scope)?.lastReadMessage;
  return tx.message.count({ where: { conversationId: c.id, senderType: { not: scope }, ...(last ? boundary(last, "gt") : {}) } });
}
export async function messageDTO(tx: Tx, row: Message, c: Conversation, scope: ChatScope | "ADMIN"): Promise<ChatMessage> {
  const cards = row.productId ? await projectCatalogInTx(tx, { ...publicQuery, storeId: c.storeId }, { productIds: [row.productId] }) : [];
  const card = cards[0], order = row.storeOrder;
  const prefix = scope === "ADMIN" ? "/admin" : "";
  return { id: row.id, conversationId: c.id, senderType: row.senderType, senderName: row.senderType === "SYSTEM" ? "Маркетплейс" : row.senderType === "STORE" ? c.store.name : c.buyer.displayName || c.buyer.firstName,
    type: row.type, text: row.text, systemEventType: row.systemEventType, createdAt: row.createdAt.toISOString(), cursor: cursor(row),
    attachments: row.attachments.flatMap(a => a.upload ? [{ id: a.id, uploadId: a.upload.id, previewPath: `${prefix}/conversations/${c.id}/uploads/${a.upload.id}`, contentType: "image/webp" as const,
      byteSize: a.upload.sizeBytes, width: a.upload.width, height: a.upload.height, position: a.position }] : []),
    product: row.productId ? { id: row.productId, available: !!card, name: card?.name ?? null, priceMinor: card?.price.minMinor ?? null, imageUrl: card?.image?.url ?? null, href: card ? `/products/${card.id}` : null } : null,
    storeOrder: order ? { id: order.id, publicNumber: order.publicNumber, status: order.status, totalMinor: order.itemsSubtotalMinor.toString(), currency: order.currency,
      href: `${scope === "STORE" ? "/seller" : scope === "ADMIN" ? "/admin" : ""}/orders/${order.id}` } : null,
    canReport: scope !== "ADMIN" && row.type === "USER_CONTENT" && row.senderType !== scope && (scope === "BUYER" ? c.buyer.status : c.store.owner.status) === "ACTIVE" };
}
async function conversationDTO(tx: Tx, c: Conversation, scope: ChatScope | "ADMIN"): Promise<ChatConversation> {
  const last = await tx.message.findFirst({ where: { conversationId: c.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], include: { _count: { select: { attachments: true } } } });
  const canSend = scope !== "ADMIN" && await sendAllowed(tx, c);
  const requiresOrderContext = !(c.buyer.status === "ACTIVE" && c.store.status === "ACTIVE" && c.store.owner.status === "ACTIVE");
  return { id: c.id, scope, store: { id: c.storeId, name: c.store.name, href: c.store.status === "ACTIVE" && c.store.owner.status === "ACTIVE" ? `/store/${c.store.slug}` : null }, buyer: { id: c.buyerId, name: c.buyer.displayName || c.buyer.firstName },
    createdAt: c.createdAt.toISOString(), lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
    lastMessage: last ? { id: last.id, text: last.text, senderType: last.senderType, hasImages: last._count.attachments > 0 } : null,
    unreadCount: scope === "ADMIN" ? 0 : await unread(tx, c, scope), canSend, requiresOrderContext, sendUnavailableReason: canSend ? (requiresOrderContext ? "Відкрийте діалог зі сторінки активного замовлення, щоб обговорити виконання зобов’язання." : null) : "Надсилання доступне активним учасникам або для виконання наявного зобов’язання.", imageMaxBytes: await imageMaxBytes(tx),
    ownLastReadMessageId: c.readStates.find(r => r.readerType === scope)?.lastReadMessageId ?? null,
    peerLastReadMessageId: scope === "ADMIN" ? null : c.readStates.find(r => r.readerType !== scope)?.lastReadMessageId ?? null,
    peerLastReadCreatedAt: scope === "ADMIN" ? null : c.readStates.find(r => r.readerType !== scope)?.lastReadMessage?.createdAt.toISOString() ?? null };
}
export async function detail(context: ChatContext, id: string) { return db.$transaction(async tx => { const { conversation, scope } = await authorize(tx, context, id); return conversationDTO(tx, conversation, scope); }, options); }
export async function list(context: ChatContext, input: { scope: ChatScope; page: number; pageSize: number; search: string }) {
  return db.$transaction(async tx => {
    await identity(tx, context, false);
    const where: Prisma.ConversationWhereInput = input.scope === "BUYER" ? { buyerId: context.actorId, store: { name: { contains: input.search, mode: "insensitive" } } }
      : { store: { ownerId: context.actorId }, buyer: { OR: [{ displayName: { contains: input.search, mode: "insensitive" } }, { firstName: { contains: input.search, mode: "insensitive" } }] } };
    const rows = await tx.conversation.findMany({ where, include: chatInclude, orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], skip: (input.page - 1) * input.pageSize, take: input.pageSize });
    const items = []; for (const row of rows) items.push(await conversationDTO(tx, row, input.scope));
    return { items, page: input.page, pageSize: input.pageSize, total: await tx.conversation.count({ where }), asOf: (await dbNow(tx)).toISOString() };
  }, { ...options, isolationLevel: "RepeatableRead" });
}
export async function unreadCounts(context: ChatContext) { return db.$transaction(async tx => {
  await identity(tx, context, false);
  // Header polling must not hydrate every conversation/profile or issue one count per conversation.
  const [counts] = await tx.$queryRaw<{ buyer: bigint; store: bigint }[]>`
    SELECT count(*) FILTER (WHERE c."buyerId" = ${context.actorId}::uuid) AS buyer,
      count(*) FILTER (WHERE c."buyerId" <> ${context.actorId}::uuid) AS store
    FROM "Conversation" c JOIN "Store" s ON s."id" = c."storeId"
    JOIN "Message" m ON m."conversationId" = c."id"
    LEFT JOIN "ConversationReadState" r ON r."conversationId" = c."id"
      AND r."readerType"::text = CASE WHEN c."buyerId" = ${context.actorId}::uuid THEN 'BUYER' ELSE 'STORE' END
    LEFT JOIN "Message" seen ON seen."id" = r."lastReadMessageId" AND seen."conversationId" = c."id"
    WHERE (c."buyerId" = ${context.actorId}::uuid OR s."ownerId" = ${context.actorId}::uuid)
      AND m."senderType"::text <> CASE WHEN c."buyerId" = ${context.actorId}::uuid THEN 'BUYER' ELSE 'STORE' END
      AND (seen."id" IS NULL OR (m."createdAt",m."id") > (seen."createdAt",seen."id"))`;
  const buyer = counts?.buyer ?? 0n, store = counts?.store ?? 0n;
  if (buyer + store > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Unread count exceeds exact integer range");
  return { buyer: Number(buyer), store: Number(store), total: Number(buyer + store) };
}, { ...options, isolationLevel: "RepeatableRead" }); }
export async function messages(context: ChatContext, id: string, input: { before?: string; after?: string; limit: number }): Promise<ChatMessagePage> {
  return db.$transaction(async tx => {
    const { conversation: c, scope } = await authorize(tx, context, id);
    const anchor = input.before || input.after ? await decodeCursor(tx, (input.before || input.after)!, id) : null;
    const direction = input.after ? "asc" : "desc";
    const rows = await tx.message.findMany({ where: { conversationId: id, ...(anchor ? boundary(anchor, input.after ? "gt" : "lt") : {}) }, include: messageInclude,
      orderBy: [{ createdAt: direction }, { id: direction }], take: input.limit });
    if (direction === "desc") rows.reverse();
    const first = rows[0], last = rows.at(-1), items = []; for (const row of rows) items.push(await messageDTO(tx, row, c, scope));
    return { items, nextBefore: first && await tx.message.count({ where: { conversationId: id, ...boundary(first, "lt") } }) ? cursor(first) : null,
      nextAfter: last && await tx.message.count({ where: { conversationId: id, ...boundary(last, "gt") } }) ? cursor(last) : null,
      latestCursor: last ? cursor(last) : null, asOf: (await dbNow(tx)).toISOString() };
  }, { ...options, isolationLevel: "RepeatableRead" });
}
export async function start(context: ChatContext, input: { storeId?: string; storeOrderId?: string }) {
  return db.$transaction(async tx => {
    await identity(tx, context, false);
    const order = input.storeOrderId ? await tx.storeOrder.findUnique({ where: { id: input.storeOrderId }, include: { store: true } }) : null;
    if (input.storeOrderId && (!order || input.storeId && input.storeId !== order.storeId)) throw missing();
    const store = await tx.store.findUnique({ where: { id: input.storeId ?? order!.storeId }, include: { owner: true } });
    if (!store) throw missing();
    const seller = !input.storeId;
    const buyerId = seller ? order!.buyerId : context.actorId;
    if (seller && store.ownerId !== context.actorId || !seller && order && order.buyerId !== context.actorId || store.ownerId === buyerId) throw missing();
    await lockIds(tx, "User", [buyerId, store.ownerId], "NO KEY UPDATE"); await lockIds(tx, "Store", [store.id], "SHARE");
    await identity(tx, context, false);
    const existing = await tx.conversation.findUnique({ where: { buyerId_storeId: { buyerId, storeId: store.id } }, include: chatInclude });
    if (existing) return { status: 200, data: await conversationDTO(tx, existing, seller ? "STORE" : "BUYER") };
    const fresh = await tx.store.findUnique({ where: { id: store.id }, include: { owner: true } }), buyer = await tx.user.findUnique({ where: { id: buyerId } });
    if (fresh?.status !== "ACTIVE" || fresh.owner.status !== "ACTIVE" || buyer?.status !== "ACTIVE" || fresh.ownerId !== store.ownerId) throw new ApiError(403, "CHAT_UNAVAILABLE", "Новий діалог зараз недоступний.");
    const row = await tx.conversation.create({ data: { buyerId, storeId: store.id }, include: chatInclude });
    return { status: 201, data: await conversationDTO(tx, row, seller ? "STORE" : "BUYER") };
  }, options);
}
export async function nextTimestamp(tx: Tx, conversationId: string) {
  const last = await tx.message.findFirst({ where: { conversationId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } });
  return new Date(Math.max((await dbNow(tx)).getTime(), (last?.createdAt.getTime() ?? 0) + 1));
}
export async function send(context: ChatContext, id: string, key: string, input: ChatSendInput) {
  return db.$transaction(async tx => {
    const { conversation: c, scope } = await lockMutation(tx, context, id, input.productId);
    const deduplicationKey = `chat:${context.actorId}:${id}:${key}`;
    const payloadHash = digest({ text: input.text, productId: input.productId, storeOrderId: input.storeOrderId, uploadIds: input.uploadIds });
    const existing = await tx.message.findUnique({ where: { deduplicationKey }, include: messageInclude });
    if (existing) {
      const metadata = existing.metadata as { payloadHash?: string } | null;
      if (metadata?.payloadHash !== payloadHash) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Цей ключ уже використано з іншими даними.");
      return messageDTO(tx, existing, c, scope);
    }
    if (scope === "ADMIN" || !await sendAllowed(tx, c, input.storeOrderId)) throw new ApiError(403, "CHAT_SEND_UNAVAILABLE", "Надсилання зараз недоступне.");
    if (input.productId && !(await projectCatalogInTx(tx, { ...publicQuery, storeId: c.storeId }, { productIds: [input.productId] })).length) throw missing();
    if (input.storeOrderId && !await tx.storeOrder.findFirst({ where: { id: input.storeOrderId, buyerId: c.buyerId, storeId: c.storeId } })) throw missing();
    if (input.productId && input.storeOrderId && !await tx.orderItem.findFirst({ where: { storeOrderId: input.storeOrderId, productId: input.productId } })) throw missing();
    const cap = await imageMaxBytes(tx);
    if (input.uploadIds.length) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "ChatUpload" WHERE "id" IN (${Prisma.join([...input.uploadIds].sort().map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR UPDATE`);
    const uploads = await tx.chatUpload.findMany({ where: { id: { in: input.uploadIds }, conversationId: id, ownerUserId: context.actorId, deletedAt: null, attachment: null } });
    if (uploads.length !== input.uploadIds.length || uploads.some(u => u.sizeBytes > cap)) throw new ApiError(409, "UPLOAD_NOT_AVAILABLE", "Зображення недоступне для прикріплення.");
    const createdAt = await nextTimestamp(tx, id);
    const row = await tx.message.create({ data: { conversationId: id, senderType: scope, senderUserId: context.actorId, type: "USER_CONTENT", text: input.text, productId: input.productId,
      storeOrderId: input.storeOrderId, deduplicationKey, metadata: { payloadHash }, createdAt,
      attachments: { create: input.uploadIds.map((uploadId, position) => { const u = uploads.find(u => u.id === uploadId)!; return { uploadId, position, url: `/conversations/${id}/uploads/${u.id}`, storageKey: u.storageKey, mimeType: u.mimeType, sizeBytes: u.sizeBytes }; }) } }, include: messageInclude });
    await tx.conversation.update({ where: { id }, data: { lastMessageAt: row.createdAt } });
    return messageDTO(tx, row, c, scope);
  }, options);
}
export async function markRead(context: ChatContext, id: string, messageId: string) {
  return db.$transaction(async tx => {
    const { conversation: c, scope } = await lockMutation(tx, context, id);
    if (scope === "ADMIN") throw missing();
    const target = await tx.message.findFirst({ where: { id: messageId, conversationId: id } }); if (!target) throw missing();
    const current = c.readStates.find(r => r.readerType === scope)?.lastReadMessage;
    const last = current && (current.createdAt > target.createdAt || current.createdAt.getTime() === target.createdAt.getTime() && current.id > target.id) ? current : target;
    await tx.conversationReadState.upsert({ where: { conversationId_readerType: { conversationId: id, readerType: scope } }, create: { conversationId: id, readerType: scope, lastReadMessageId: last.id, lastReadAt: last.createdAt }, update: { lastReadMessageId: last.id, lastReadAt: last.createdAt } });
    const fresh = await tx.conversation.findUniqueOrThrow({ where: { id }, include: chatInclude });
    return { lastReadMessageId: last.id, lastReadAt: last.createdAt.toISOString(), unreadCount: await unread(tx, fresh, scope) };
  }, options);
}
/** Caller owns all business locks. This helper acquires only Conversation and never backdates transport order. */
export async function appendSystemMessage(tx: Tx, input: { storeOrderId: string; type: ChatSystemEvent; entityId: string; eventVersionOrId: string | number; occurredAt?: Date; label?: string }) {
  const order = await tx.storeOrder.findUniqueOrThrow({ where: { id: input.storeOrderId }, include: { store: { select: { ownerId: true } } } });
  // Commerce permits self-store purchases, but chat requires two distinct participants.
  // Keep the business event in its own history without creating a self-conversation.
  if (order.buyerId === order.store.ownerId) return null;
  const c = await tx.conversation.upsert({ where: { buyerId_storeId: { buyerId: order.buyerId, storeId: order.storeId } }, create: { buyerId: order.buyerId, storeId: order.storeId }, update: {} });
  await lockConversation(tx, c.id);
  const deduplicationKey = `${input.type}:${input.entityId}:${input.eventVersionOrId}`;
  const existing = await tx.message.findUnique({ where: { deduplicationKey } });
  if (existing) { if (existing.conversationId !== c.id || existing.storeOrderId !== order.id) throw new Error("System event identity mismatch"); return existing; }
  const createdAt = await nextTimestamp(tx, c.id);
  const row = await tx.message.create({ data: { conversationId: c.id, senderType: "SYSTEM", type: "SYSTEM_EVENT", storeOrderId: order.id, systemEventType: input.type, deduplicationKey, createdAt,
    metadata: { entityId: input.entityId, eventVersionOrId: input.eventVersionOrId, occurredAt: (input.occurredAt ?? createdAt).toISOString(), ...(input.label ? { label: input.label.slice(0, 200) } : {}) } } });
  await tx.conversation.update({ where: { id: c.id }, data: { lastMessageAt: row.createdAt } });
  return row;
}
