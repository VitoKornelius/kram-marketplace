import { z } from "zod";
export { uuidInput, keyInput, noBody, noQuery } from "../cart/validation.js";
import { uuidInput } from "../cart/validation.js";

export const expectedVersion = z.number().int().min(0).max(2147483647);
const rating = z.number().int().min(1).max(5);
const text = (minimum: number, maximum: number) => z.string()
  .refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value), "Текст не має містити керівних символів.")
  .transform(value => value.trim())
  .refine(value => [...value].length >= minimum && [...value].length <= maximum, "Текст має допустиму довжину.");
const comment = text(0, 5000), content = text(1, 5000), reason = text(1, 2000);
const scores = { overallRating: rating, communicationRating: rating, processingSpeedRating: rating, serviceRating: rating };
export const createProductInput = z.object({ verifiedOrderItemId: uuidInput, rating, comment: comment.default("") }).strict();
export const createStoreInput = z.object({ ...scores, comment: comment.default("") }).strict();
export const editProductInput = z.object({ expectedVersion, rating: rating.optional(), comment: comment.optional() }).strict()
  .refine(value => value.rating !== undefined || value.comment !== undefined, "Вкажіть змінене поле.");
export const editStoreInput = z.object({ expectedVersion, overallRating: rating.optional(), communicationRating: rating.optional(),
  processingSpeedRating: rating.optional(), serviceRating: rating.optional(), comment: comment.optional() }).strict()
  .refine(value => Object.keys(value).some(key => key !== "expectedVersion"), "Вкажіть змінене поле.");
export const deleteInput = z.object({ expectedVersion }).strict();
export const createReplyInput = z.union([
  z.object({ productReviewId: uuidInput, content }).strict(), z.object({ storeReviewId: uuidInput, content }).strict(),
]);
export const editReplyInput = z.object({ expectedVersion, content }).strict();
export const reviewType = z.enum(["PRODUCT_REVIEW", "STORE_REVIEW"]);
export const moderateInput = z.object({ type: reviewType, expectedVersion, reason }).strict();
export const moderateReplyInput = z.object({ expectedVersion, reason }).strict();
const positiveQuery = z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().max(100000));
const paging = { page: positiveQuery.default(1), pageSize: positiveQuery.pipe(z.number().max(100)).default(20) };
const status = z.enum(["PUBLISHED", "HIDDEN", "USER_DELETED"]);
export const pageInput = z.object(paging).strict();
const selectedFirstPage = (value: { reviewId?: string; page: number }) => !value.reviewId || value.page === 1;
const privatePaging = { ...paging, reviewId: uuidInput.optional() };
export const mineInput = z.object({ ...privatePaging, type: reviewType, status: status.optional() }).strict()
  .refine(selectedFirstPage, "Вибраний відгук доступний на першій сторінці.");
export const sellerInput = z.object({ ...privatePaging, type: reviewType, status: status.optional(),
  reply: z.enum(["PRESENT", "ABSENT"]).optional() }).strict()
  .refine(selectedFirstPage, "Вибраний відгук доступний на першій сторінці.");
export const adminInput = z.object({ ...privatePaging, type: z.enum(["PRODUCT_REVIEW", "STORE_REVIEW", "REVIEW_REPLY"]), status: status.optional() }).strict()
  .refine(selectedFirstPage, "Вибраний відгук доступний на першій сторінці.")
  .refine(value => value.type !== "REVIEW_REPLY" || value.status !== "USER_DELETED", "Відповідь не має такого стану.");
export const slugInput = z.string().min(1).max(200).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export type PageInput = z.infer<typeof pageInput>;
export type ReviewListInput = z.infer<typeof sellerInput>;
export type AdminListInput = z.infer<typeof adminInput>;
