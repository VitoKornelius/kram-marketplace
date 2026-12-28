import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { Prisma } from "../generated/prisma/client.js";
import { runIdempotentOperation } from "../common/idempotency.js";
export type Tx = Prisma.TransactionClient;
export type OperationContext = { actorId: string; key: string; requestId: string };
export const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Магазин або його ресурс не знайдено.");
export function conflict(code: string, message: string): never { throw new ApiError(409, code, message); }
export function expected(actual: number, version: number) {
  if (actual !== version) conflict("VERSION_CONFLICT", "Дані вже змінено. Оновіть сторінку та узгодьте свої зміни.");
}
/** User -> Store -> child is shared with product and moderation writers. */
export async function sellerStore(tx: Tx, actorId: string, lock = false) {
  if (lock) await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId}::uuid FOR NO KEY UPDATE`;
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { status: true, role: true } });
  if (!actor) throw new ApiError(401, "AUTH_REQUIRED", "Увійдіть до облікового запису.");
  if (actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  const target = await tx.store.findUnique({ where: { ownerId: actorId } });
  if (!target) throw missing();
  if (lock) await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${target.id}::uuid FOR UPDATE`;
  const store = lock ? await tx.store.findUnique({ where: { id: target.id } }) : target;
  if (!store || store.ownerId !== actorId) throw missing();
  if (store.status !== "ACTIVE") throw new ApiError(403, "STORE_NOT_ACTIVE", "Керування вітриною доступне активному магазину.");
  return store;
}
export function snapshot<T>(read: (tx: Tx) => Promise<T>) {
  return db.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 30000 });
}
export async function operation(context: OperationContext, scope: string, id: string | null, input: unknown,
  execute: (tx: Tx, store: Awaited<ReturnType<typeof sellerStore>>) => Promise<unknown>, status = 200) {
  // Authorization precedes replay, while version/state checks remain inside the
  // idempotent callback. A blocked store cannot replay a private response.
  await snapshot(tx => sellerStore(tx, context.actorId));
  return runIdempotentOperation({ actorUserId: context.actorId, scope, key: context.key, requestId: context.requestId,
    payload: { id, input }, execute: async tx => {
      const store = await sellerStore(tx, context.actorId, true);
      return { status, body: { data: await execute(tx, store) } };
    } });
}
export async function ownMedia(tx: Tx, storeId: string, ids: string[], lock = false) {
  const unique = [...new Set(ids)].sort();
  if (lock && unique.length) await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "StorefrontMedia"
    WHERE "storeId" = ${storeId}::uuid AND "id" IN (${Prisma.join(unique.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR SHARE`);
  const rows = unique.length ? await tx.storefrontMedia.findMany({ where: { id: { in: unique }, storeId, deletedAt: null } }) : [];
  if (rows.length !== unique.length) throw missing();
  return rows;
}
