import { Prisma, type PrismaClient } from "../../src/generated/prisma/client.js";

// Category administration locks the tree in UUID order. Parallel suite cleanup
// must join that ordering before taking row locks, rather than letting an
// unordered UPDATE acquire several category locks in the opposite order.
export async function deactivateFixtureCategories(db: PrismaClient, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return;
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(42004, 1)`;
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Category" WHERE "id" IN (${Prisma.join(sorted.map(id => Prisma.sql`${id}::uuid`))}) ORDER BY "id" FOR UPDATE`);
    await tx.category.updateMany({ where: { id: { in: sorted } }, data: { status: "INACTIVE" } });
  }, { timeout: 15000 });
}
