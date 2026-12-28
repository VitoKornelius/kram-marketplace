/** Verified reviews: public projections never contain order or moderator identity. */
import type { Pagination } from "./index.js";

export type ReviewType = "PRODUCT_REVIEW" | "STORE_REVIEW";
export type ReviewTargetType = ReviewType | "REVIEW_REPLY";
export type ReviewStatus = "PUBLISHED" | "HIDDEN" | "USER_DELETED";
export type ReviewReplyStatus = "PUBLISHED" | "HIDDEN";
export type ReviewDistribution = { 1: number; 2: number; 3: number; 4: number; 5: number };
export type ProductReviewSummary = {
  averageRating: number | null; reviewCount: number; distribution: ReviewDistribution;
};
export type StoreReviewSummary = {
  averageOverallRating: number | null; averageCommunicationRating: number | null;
  averageProcessingSpeedRating: number | null; averageServiceRating: number | null;
  reviewCount: number; distribution: ReviewDistribution;
};
export type StoreReviewScores = {
  overallRating: number; communicationRating: number; processingSpeedRating: number; serviceRating: number;
};
export type PublicReviewReply = {
  id: string; content: string; createdAt: string; editedAt: string | null;
};
type PublicReviewBase = {
  id: string; author: { name: string }; comment: string; verified: true;
  createdAt: string; editedAt: string | null; reply: PublicReviewReply | null;
};
export type PublicProductReview = PublicReviewBase & { type: "PRODUCT_REVIEW"; rating: number };
export type PublicStoreReview = PublicReviewBase & StoreReviewScores & { type: "STORE_REVIEW" };
export type ProductReviewPage = {
  product: { id: string; name: string }; summary: ProductReviewSummary;
  items: PublicProductReview[]; pagination: Pagination;
};
export type StoreReviewPage = {
  store: { id: string; name: string; slug: string }; summary: StoreReviewSummary;
  items: PublicStoreReview[]; pagination: Pagination;
};
export type StoreReviewsProjection = {
  rating: number | null; reviewCount: number; items: PublicStoreReview[];
};
export type ReviewAction = "EDIT" | "DELETE" | "REPLY" | "HIDE" | "RESTORE";
export type PrivateReviewReply = PublicReviewReply & {
  version: number; status: ReviewReplyStatus; moderatedAt: string | null;
  /** Present only in the administrative projection. */
  moderatedByAdminId?: string | null;
  moderationReason: string | null; actions: Exclude<ReviewAction, "DELETE" | "REPLY">[];
};
export type ReviewReference = {
  id: string; type: ReviewType; status: ReviewStatus; version: number;
};
/** Seller USER_DELETED entries retain identity/status but suppress buyer content. */
export type PrivateReview = ReviewReference & {
  author: { name: string; id?: string }; store: { id: string; name: string; slug: string };
  product: { id: string; name: string } | null;
  storeOrderId: string; verifiedOrderItemId: string | null; verified: true;
  rating: number | null; scores: StoreReviewScores | null; comment: string | null;
  createdAt: string; editedAt: string | null; moderatedAt: string | null;
  moderationReason: string | null; actions: ReviewAction[]; reply: PrivateReviewReply | null;
  /** Present only in the administrative projection, like author.id. */
  moderatedByAdminId?: string | null;
};
export type AdminReviewReply = PrivateReviewReply & {
  type: "REVIEW_REPLY"; parent: ReviewReference; store: { id: string; name: string; slug: string };
  product: { id: string; name: string } | null; author: { name: string; id?: string };
};
export type PrivateReviewPage = { items: PrivateReview[]; pagination: Pagination };
export type AdminReviewPage = { items: (PrivateReview | AdminReviewReply)[]; pagination: Pagination };
export type ReviewEligibility = {
  storeOrderId: string; orderStatus: string;
  products: { productId: string; productName: string; verifiedOrderItemId: string;
    eligible: boolean; reason: string | null; existing: ReviewReference | null }[];
  store: { storeId: string; storeName: string; eligible: boolean; reason: string | null; existing: ReviewReference | null };
};
export type CreateProductReviewInput = { verifiedOrderItemId: string; rating: number; comment?: string };
export type EditProductReviewInput = { expectedVersion: number; rating?: number; comment?: string };
export type CreateStoreReviewInput = StoreReviewScores & { comment?: string };
export type EditStoreReviewInput = Partial<StoreReviewScores> & { expectedVersion: number; comment?: string };
export type DeleteReviewInput = { expectedVersion: number };
export type CreateReviewReplyInput = ({ productReviewId: string; storeReviewId?: never } |
  { productReviewId?: never; storeReviewId: string }) & { content: string };
export type EditReviewReplyInput = { expectedVersion: number; content: string };
export type ModerateReviewInput = { type: ReviewType; expectedVersion: number; reason: string };
export type ModerateReviewReplyInput = { expectedVersion: number; reason: string };
export type ReviewMutationReceipt = {
  type: ReviewTargetType; id: string; version: number; status: ReviewStatus;
  action: "CREATE" | "EDIT" | "DELETE" | "HIDE" | "RESTORE"; changed: boolean; occurredAt: string;
};
