CREATE EXTENSION IF NOT EXISTS citext;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('USER', 'ADMIN');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'BLOCKED');

-- CreateEnum
CREATE TYPE "AuthTokenType" AS ENUM ('PASSWORD_RESET', 'EMAIL_VERIFICATION');

-- CreateEnum
CREATE TYPE "StoreStatus" AS ENUM ('DRAFT', 'PENDING_REVIEW', 'ACTIVE', 'REJECTED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "CategoryStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "AttributeType" AS ENUM ('TEXT', 'NUMBER', 'BOOLEAN', 'SELECT', 'MULTISELECT');

-- CreateEnum
CREATE TYPE "AttributeStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "ProductPublicationStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "CollectionStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "CollectionType" AS ENUM ('MANUAL', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "StoreDesignStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "StoreTemplate" AS ENUM ('CLASSIC', 'MODERN');

-- CreateEnum
CREATE TYPE "StoreSectionType" AS ENUM ('HERO', 'COLLECTION_LIST', 'FEATURED_PRODUCTS', 'NEW_PRODUCTS', 'PROMO_BANNER', 'IMAGE_WITH_TEXT', 'STORE_REVIEWS', 'TEXT_BLOCK');

-- CreateEnum
CREATE TYPE "CheckoutOrderStatus" AS ENUM ('PENDING_PAYMENT', 'PAID', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DeliveryMethod" AS ENUM ('BRANCH', 'COURIER');

-- CreateEnum
CREATE TYPE "StoreOrderStatus" AS ENUM ('PENDING_PAYMENT', 'PAID', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'DISPUTED', 'REFUNDED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PROCESSING', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentAllocationStatus" AS ENUM ('HELD', 'DISPUTED', 'RELEASED', 'REFUNDED', 'PAID_OUT');

-- CreateEnum
CREATE TYPE "ShipmentStatus" AS ENUM ('PENDING', 'SHIPPED', 'RECEIVED_CONFIRMED');

-- CreateEnum
CREATE TYPE "OrderActorType" AS ENUM ('BUYER', 'STORE', 'ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "CancellationReason" AS ENUM ('BUYER_CHANGED_MIND', 'BUYER_ORDER_MISTAKE', 'SELLER_OUT_OF_STOCK', 'SELLER_ITEM_DAMAGED', 'SELLER_CANNOT_FULFILL', 'ADMIN_DECISION', 'OTHER');

-- CreateEnum
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'RETURN_SHIPPED', 'RETURN_RECEIVED', 'REFUNDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReturnReason" AS ENUM ('WRONG_ITEM', 'DAMAGED', 'NOT_AS_DESCRIBED', 'MISSING_ITEMS', 'OTHER');

-- CreateEnum
CREATE TYPE "RestockDecision" AS ENUM ('PENDING', 'RESTOCK', 'DO_NOT_RESTOCK');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'RESOLVED');

-- CreateEnum
CREATE TYPE "DisputeDecision" AS ENUM ('BUYER', 'STORE');

-- CreateEnum
CREATE TYPE "DisputeReason" AS ENUM ('NOT_RECEIVED', 'WRONG_ITEM', 'DAMAGED', 'NOT_AS_DESCRIBED', 'MISSING_ITEMS', 'OTHER');

-- CreateEnum
CREATE TYPE "InventoryMovementReason" AS ENUM ('INITIAL_STOCK', 'SELLER_ADJUSTMENT', 'PAYMENT_CAPTURE', 'ORDER_CANCELLATION', 'RETURN_RESTOCK');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('PROCESSING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "ReviewStatus" AS ENUM ('PUBLISHED', 'HIDDEN', 'USER_DELETED');

-- CreateEnum
CREATE TYPE "ReviewReplyStatus" AS ENUM ('PUBLISHED', 'HIDDEN');

-- CreateEnum
CREATE TYPE "ReportTargetType" AS ENUM ('PRODUCT', 'STORE', 'PRODUCT_REVIEW', 'STORE_REVIEW', 'REVIEW_REPLY', 'MESSAGE');

-- CreateEnum
CREATE TYPE "ReportReason" AS ENUM ('FRAUD', 'PROHIBITED_ITEM', 'WRONG_CATEGORY', 'MISLEADING_DESCRIPTION', 'ABUSIVE_CONTENT', 'SPAM', 'PERSONAL_DATA', 'IRRELEVANT_CONTENT', 'POLICY_VIOLATION', 'OTHER');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'RESOLVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ReportResolutionAction" AS ENUM ('NO_ACTION', 'PRODUCT_BLOCKED', 'STORE_BLOCKED', 'USER_BLOCKED', 'REVIEW_HIDDEN', 'REVIEW_REPLY_HIDDEN', 'MESSAGE_VIOLATION_RECORDED', 'OTHER');

-- CreateEnum
CREATE TYPE "ConversationReaderType" AS ENUM ('BUYER', 'STORE');

-- CreateEnum
CREATE TYPE "MessageSenderType" AS ENUM ('BUYER', 'STORE', 'SYSTEM');

-- CreateEnum
CREATE TYPE "MessageType" AS ENUM ('USER_CONTENT', 'SYSTEM_EVENT');

-- CreateEnum
CREATE TYPE "MessageSystemEventType" AS ENUM ('ORDER_CREATED', 'ORDER_CONFIRMED', 'ORDER_SHIPPED', 'DISPUTE_OPENED', 'DISPUTE_RESOLVED', 'RETURN_APPROVED', 'RETURN_SHIPPED', 'RETURN_RECEIVED');

-- CreateEnum
CREATE TYPE "MessageAttachmentType" AS ENUM ('IMAGE');

-- CreateEnum
CREATE TYPE "NotificationContext" AS ENUM ('BUYER', 'SELLER', 'ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "NotificationEntityType" AS ENUM ('STORE', 'PRODUCT', 'CHECKOUT_ORDER', 'STORE_ORDER', 'PAYMENT', 'DISPUTE', 'RETURN_REQUEST', 'PRODUCT_REVIEW', 'STORE_REVIEW', 'MESSAGE', 'MODERATION_REPORT', 'USER');

-- CreateEnum
CREATE TYPE "AnalyticsEventType" AS ENUM ('STORE_VIEW', 'PRODUCT_VIEW', 'ADD_TO_CART', 'CHECKOUT_STARTED');

-- CreateEnum
CREATE TYPE "AnalyticsEventSource" AS ENUM ('PUBLIC_VIEW', 'BACKEND_CART', 'BACKEND_CHECKOUT');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'DELIVERED', 'FAILED');

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "displayName" TEXT,
    "phone" TEXT,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "emailVerifiedAt" TIMESTAMPTZ(3),
    "blockedAt" TIMESTAMPTZ(3),
    "blockedReason" TEXT,
    "blockedByAdminId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "userAgent" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthToken" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "AuthTokenType" NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "usedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Store" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "shortDescription" TEXT NOT NULL,
    "description" TEXT,
    "logoUrl" TEXT,
    "primaryCategoryId" UUID,
    "status" "StoreStatus" NOT NULL DEFAULT 'DRAFT',
    "lowStockThreshold" INTEGER NOT NULL DEFAULT 5,
    "submittedAt" TIMESTAMPTZ(3),
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedByAdminId" UUID,
    "moderationReason" TEXT,
    "blockedAt" TIMESTAMPTZ(3),
    "activePublishedDesignId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Store_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Category" (
    "id" UUID NOT NULL,
    "parentId" UUID,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "status" "CategoryStatus" NOT NULL DEFAULT 'ACTIVE',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CategoryAttribute" (
    "id" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "AttributeType" NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "filterable" BOOLEAN NOT NULL DEFAULT false,
    "comparable" BOOLEAN NOT NULL DEFAULT false,
    "unit" TEXT,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "status" "AttributeStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CategoryAttribute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CategoryAttributeOption" (
    "id" UUID NOT NULL,
    "attributeId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CategoryAttributeOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Product" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "publicationStatus" "ProductPublicationStatus" NOT NULL DEFAULT 'DRAFT',
    "hasVariants" BOOLEAN NOT NULL DEFAULT false,
    "priceMinor" BIGINT NOT NULL,
    "salePriceMinor" BIGINT,
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "stockQuantity" INTEGER,
    "publishedAt" TIMESTAMPTZ(3),
    "blockedAt" TIMESTAMPTZ(3),
    "blockedReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductImage" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "altText" TEXT,
    "position" INTEGER NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductAttributeValue" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "attributeId" UUID NOT NULL,
    "textValue" TEXT,
    "numberValue" DECIMAL(30,10),
    "booleanValue" BOOLEAN,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductAttributeValue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductAttributeOptionSelection" (
    "productAttributeValueId" UUID NOT NULL,
    "optionId" UUID NOT NULL,

    CONSTRAINT "ProductAttributeOptionSelection_pkey" PRIMARY KEY ("productAttributeValueId","optionId")
);

-- CreateTable
CREATE TABLE "ProductOption" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "categoryAttributeId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductOptionValue" (
    "id" UUID NOT NULL,
    "productOptionId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "categoryAttributeOptionId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductOptionValue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductVariant" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "combinationKey" TEXT NOT NULL,
    "priceOverrideMinor" BIGINT,
    "salePriceOverrideMinor" BIGINT,
    "stockQuantity" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductVariantOptionValue" (
    "variantId" UUID NOT NULL,
    "productOptionId" UUID NOT NULL,
    "optionValueId" UUID NOT NULL,

    CONSTRAINT "ProductVariantOptionValue_pkey" PRIMARY KEY ("variantId","productOptionId")
);

-- CreateTable
CREATE TABLE "SkuRegistry" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "sku" TEXT NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SkuRegistry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Collection" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "imageUrl" TEXT,
    "status" "CollectionStatus" NOT NULL DEFAULT 'ACTIVE',
    "type" "CollectionType" NOT NULL DEFAULT 'MANUAL',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Collection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CollectionProduct" (
    "collectionId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionProduct_pkey" PRIMARY KEY ("collectionId","productId")
);

-- CreateTable
CREATE TABLE "StoreDesignVersion" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "status" "StoreDesignStatus" NOT NULL DEFAULT 'DRAFT',
    "template" "StoreTemplate" NOT NULL DEFAULT 'CLASSIC',
    "globalConfig" JSONB NOT NULL DEFAULT '{}',
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "StoreDesignVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreSection" (
    "id" UUID NOT NULL,
    "designVersionId" UUID NOT NULL,
    "type" "StoreSectionType" NOT NULL,
    "position" INTEGER NOT NULL,
    "isVisible" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StoreSection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Cart" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Cart_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CartItem" (
    "id" UUID NOT NULL,
    "cartId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID,
    "itemKey" VARCHAR(64) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "isSelected" BOOLEAN NOT NULL DEFAULT true,
    "addedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CartItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CheckoutOrder" (
    "id" UUID NOT NULL,
    "publicNumber" BIGSERIAL NOT NULL,
    "buyerId" UUID NOT NULL,
    "status" "CheckoutOrderStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "totalAmountMinor" BIGINT NOT NULL,
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "successfulPaymentId" UUID,
    "paidAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CheckoutOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CheckoutDeliverySnapshot" (
    "id" UUID NOT NULL,
    "checkoutOrderId" UUID NOT NULL,
    "recipientFirstName" VARCHAR(100) NOT NULL,
    "recipientLastName" VARCHAR(100) NOT NULL,
    "recipientPhone" VARCHAR(32) NOT NULL,
    "recipientEmail" VARCHAR(254) NOT NULL,
    "city" VARCHAR(160) NOT NULL,
    "deliveryMethod" "DeliveryMethod" NOT NULL,
    "requestedCarrier" VARCHAR(80) NOT NULL,
    "branchNumber" VARCHAR(120),
    "addressLine" VARCHAR(500),
    "postalCode" VARCHAR(20),
    "deliveryNote" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CheckoutDeliverySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreOrder" (
    "id" UUID NOT NULL,
    "publicNumber" VARCHAR(64) NOT NULL,
    "checkoutOrderId" UUID NOT NULL,
    "sequenceNumber" INTEGER NOT NULL,
    "storeId" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "status" "StoreOrderStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "itemsSubtotalMinor" BIGINT NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "platformFeeMinor" BIGINT NOT NULL,
    "sellerAmountMinor" BIGINT NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3),
    "processingAt" TIMESTAMPTZ(3),
    "shippedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "cancelledAt" TIMESTAMPTZ(3),
    "disputedAt" TIMESTAMPTZ(3),
    "refundedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StoreOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID,
    "productName" VARCHAR(255) NOT NULL,
    "productSlug" VARCHAR(255) NOT NULL,
    "variantName" VARCHAR(255),
    "selectedOptions" JSONB NOT NULL DEFAULT '{}',
    "sku" VARCHAR(100),
    "imageUrl" TEXT,
    "regularUnitPriceMinor" BIGINT NOT NULL,
    "unitPriceMinor" BIGINT NOT NULL,
    "discountMinor" BIGINT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "lineTotalMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "publicNumber" BIGSERIAL NOT NULL,
    "checkoutOrderId" UUID NOT NULL,
    "provider" VARCHAR(40) NOT NULL DEFAULT 'DEMO',
    "providerPaymentId" VARCHAR(255),
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "totalAmountMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "failureCode" VARCHAR(80),
    "failureMessage" TEXT,
    "processingAt" TIMESTAMPTZ(3),
    "paidAt" TIMESTAMPTZ(3),
    "failedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentAllocation" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "checkoutOrderId" UUID NOT NULL,
    "grossAmountMinor" BIGINT NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "platformFeeMinor" BIGINT NOT NULL,
    "sellerAmountMinor" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'UAH',
    "status" "PaymentAllocationStatus" NOT NULL DEFAULT 'HELD',
    "heldAt" TIMESTAMPTZ(3),
    "releasedAt" TIMESTAMPTZ(3),
    "disputedAt" TIMESTAMPTZ(3),
    "refundedAt" TIMESTAMPTZ(3),
    "paidOutAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentAllocationStatusHistory" (
    "id" UUID NOT NULL,
    "paymentAllocationId" UUID NOT NULL,
    "fromStatus" "PaymentAllocationStatus",
    "toStatus" "PaymentAllocationStatus" NOT NULL,
    "actorType" "OrderActorType" NOT NULL,
    "actorUserId" UUID,
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAllocationStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Shipment" (
    "id" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "carrier" VARCHAR(80),
    "trackingNumber" VARCHAR(120),
    "status" "ShipmentStatus" NOT NULL DEFAULT 'PENDING',
    "shippedAt" TIMESTAMPTZ(3),
    "receivedConfirmedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Shipment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderCancellation" (
    "id" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "initiatedByType" "OrderActorType" NOT NULL,
    "initiatedByUserId" UUID,
    "reason" "CancellationReason" NOT NULL,
    "comment" TEXT,
    "previousStatus" "StoreOrderStatus" NOT NULL,
    "cancelledAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderCancellation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReturnRequest" (
    "id" UUID NOT NULL,
    "publicNumber" BIGSERIAL NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "disputeId" UUID,
    "buyerId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "reason" "ReturnReason" NOT NULL,
    "comment" TEXT,
    "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "approvedByUserId" UUID,
    "decisionReason" TEXT,
    "returnCarrier" VARCHAR(80),
    "returnTrackingNumber" VARCHAR(120),
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMPTZ(3),
    "rejectedAt" TIMESTAMPTZ(3),
    "returnShippedAt" TIMESTAMPTZ(3),
    "returnReceivedAt" TIMESTAMPTZ(3),
    "refundedAt" TIMESTAMPTZ(3),
    "restockDecision" "RestockDecision" NOT NULL DEFAULT 'PENDING',
    "restockedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ReturnRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dispute" (
    "id" UUID NOT NULL,
    "publicNumber" BIGSERIAL NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "openedByUserId" UUID NOT NULL,
    "reason" "DisputeReason" NOT NULL,
    "description" TEXT NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "decision" "DisputeDecision",
    "returnRequired" BOOLEAN NOT NULL DEFAULT false,
    "assignedAdminId" UUID,
    "decisionReason" TEXT,
    "openedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Dispute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisputeEvidence" (
    "id" UUID NOT NULL,
    "disputeId" UUID NOT NULL,
    "uploadedByUserId" UUID NOT NULL,
    "messageId" UUID,
    "imageUrl" TEXT,
    "storageKey" TEXT,
    "description" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DisputeEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderStatusHistory" (
    "id" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "fromStatus" "StoreOrderStatus",
    "toStatus" "StoreOrderStatus" NOT NULL,
    "actorType" "OrderActorType" NOT NULL,
    "actorUserId" UUID,
    "reason" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InventoryMovement" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "orderItemId" UUID,
    "reason" "InventoryMovementReason" NOT NULL,
    "quantityBefore" INTEGER NOT NULL,
    "quantityDelta" INTEGER NOT NULL,
    "quantityAfter" INTEGER NOT NULL,
    "operationKey" VARCHAR(200) NOT NULL,
    "actorUserId" UUID,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryMovement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyRecord" (
    "id" UUID NOT NULL,
    "actorUserId" UUID NOT NULL,
    "scope" VARCHAR(100) NOT NULL,
    "key" VARCHAR(128) NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'PROCESSING',
    "processingToken" UUID NOT NULL,
    "processingStartedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMPTZ(3) NOT NULL,
    "responseStatus" INTEGER,
    "responseBody" JSONB,
    "errorCode" VARCHAR(100),
    "completedAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductReview" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "verifiedOrderItemId" UUID NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT NOT NULL,
    "status" "ReviewStatus" NOT NULL DEFAULT 'PUBLISHED',
    "editedAt" TIMESTAMPTZ(3),
    "moderatedAt" TIMESTAMPTZ(3),
    "moderatedByAdminId" UUID,
    "moderationReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProductReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreReview" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "storeOrderId" UUID NOT NULL,
    "overallRating" INTEGER NOT NULL,
    "communicationRating" INTEGER NOT NULL,
    "processingSpeedRating" INTEGER NOT NULL,
    "serviceRating" INTEGER NOT NULL,
    "comment" TEXT NOT NULL,
    "status" "ReviewStatus" NOT NULL DEFAULT 'PUBLISHED',
    "editedAt" TIMESTAMPTZ(3),
    "moderatedAt" TIMESTAMPTZ(3),
    "moderatedByAdminId" UUID,
    "moderationReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StoreReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewReply" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "repliedByUserId" UUID NOT NULL,
    "productReviewId" UUID,
    "storeReviewId" UUID,
    "content" TEXT NOT NULL,
    "status" "ReviewReplyStatus" NOT NULL DEFAULT 'PUBLISHED',
    "editedAt" TIMESTAMPTZ(3),
    "moderatedAt" TIMESTAMPTZ(3),
    "moderatedByAdminId" UUID,
    "moderationReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ReviewReply_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModerationReport" (
    "id" UUID NOT NULL,
    "publicNumber" TEXT NOT NULL,
    "reporterUserId" UUID NOT NULL,
    "targetType" "ReportTargetType" NOT NULL,
    "productId" UUID,
    "storeId" UUID,
    "productReviewId" UUID,
    "storeReviewId" UUID,
    "reviewReplyId" UUID,
    "messageId" UUID,
    "reason" "ReportReason" NOT NULL,
    "description" TEXT NOT NULL,
    "status" "ReportStatus" NOT NULL DEFAULT 'OPEN',
    "assignedAdminId" UUID,
    "resolutionAction" "ReportResolutionAction",
    "resolutionReason" TEXT,
    "resolvedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ModerationReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Conversation" (
    "id" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "lastMessageAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConversationReadState" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "readerType" "ConversationReaderType" NOT NULL,
    "lastReadMessageId" UUID,
    "lastReadAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConversationReadState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "senderType" "MessageSenderType" NOT NULL,
    "senderUserId" UUID,
    "type" "MessageType" NOT NULL,
    "text" TEXT,
    "productId" UUID,
    "storeOrderId" UUID,
    "systemEventType" "MessageSystemEventType",
    "metadata" JSONB,
    "deduplicationKey" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MessageAttachment" (
    "id" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "type" "MessageAttachmentType" NOT NULL DEFAULT 'IMAGE',
    "url" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MessageAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" UUID NOT NULL,
    "recipientUserId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "context" "NotificationContext" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "entityType" "NotificationEntityType",
    "entityId" UUID,
    "actionUrl" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "deduplicationKey" TEXT NOT NULL,
    "readAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationPreference" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "emailOrderUpdates" BOOLEAN NOT NULL DEFAULT true,
    "emailDisputeReturnUpdates" BOOLEAN NOT NULL DEFAULT true,
    "emailStoreModeration" BOOLEAN NOT NULL DEFAULT true,
    "emailReviewUpdates" BOOLEAN NOT NULL DEFAULT true,
    "emailLowStock" BOOLEAN NOT NULL DEFAULT true,
    "marketingEmail" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Favorite" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Favorite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComparisonList" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ComparisonList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComparisonItem" (
    "id" UUID NOT NULL,
    "comparisonListId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "selectedVariantId" UUID,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ComparisonItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnalyticsEvent" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "userId" UUID,
    "sessionId" UUID NOT NULL,
    "eventType" "AnalyticsEventType" NOT NULL,
    "source" "AnalyticsEventSource" NOT NULL,
    "deduplicationKey" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAuditLog" (
    "id" UUID NOT NULL,
    "adminId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "requestId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSetting" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedByAdminId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL,
    "topic" TEXT NOT NULL,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMPTZ(3),
    "lockToken" UUID,
    "deliveredAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "User_blockedByAdminId_idx" ON "User"("blockedByAdminId");

-- CreateIndex
CREATE INDEX "User_status_createdAt_idx" ON "User"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_refreshTokenHash_key" ON "AuthSession"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "AuthSession_userId_revokedAt_idx" ON "AuthSession"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "AuthSession_expiresAt_idx" ON "AuthSession"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AuthToken_tokenHash_key" ON "AuthToken"("tokenHash");

-- CreateIndex
CREATE INDEX "AuthToken_userId_type_usedAt_idx" ON "AuthToken"("userId", "type", "usedAt");

-- CreateIndex
CREATE INDEX "AuthToken_expiresAt_idx" ON "AuthToken"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "Store_ownerId_key" ON "Store"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "Store_slug_key" ON "Store"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "Store_activePublishedDesignId_key" ON "Store"("activePublishedDesignId");

-- CreateIndex
CREATE INDEX "Store_primaryCategoryId_idx" ON "Store"("primaryCategoryId");

-- CreateIndex
CREATE INDEX "Store_reviewedByAdminId_idx" ON "Store"("reviewedByAdminId");

-- CreateIndex
CREATE INDEX "Store_status_submittedAt_idx" ON "Store"("status", "submittedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Category_path_key" ON "Category"("path");

-- CreateIndex
CREATE INDEX "Category_parentId_status_sortOrder_idx" ON "Category"("parentId", "status", "sortOrder");

-- CreateIndex
CREATE INDEX "CategoryAttribute_categoryId_status_displayOrder_idx" ON "CategoryAttribute"("categoryId", "status", "displayOrder");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryAttribute_categoryId_slug_key" ON "CategoryAttribute"("categoryId", "slug");

-- CreateIndex
CREATE INDEX "CategoryAttributeOption_attributeId_isActive_sortOrder_idx" ON "CategoryAttributeOption"("attributeId", "isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryAttributeOption_attributeId_value_key" ON "CategoryAttributeOption"("attributeId", "value");

-- CreateIndex
CREATE UNIQUE INDEX "CategoryAttributeOption_id_attributeId_key" ON "CategoryAttributeOption"("id", "attributeId");

-- CreateIndex
CREATE INDEX "Product_categoryId_publicationStatus_createdAt_idx" ON "Product"("categoryId", "publicationStatus", "createdAt");

-- CreateIndex
CREATE INDEX "Product_storeId_publicationStatus_createdAt_idx" ON "Product"("storeId", "publicationStatus", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Product_storeId_slug_key" ON "Product"("storeId", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "Product_id_storeId_key" ON "Product"("id", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductImage_productId_position_key" ON "ProductImage"("productId", "position");

-- CreateIndex
CREATE INDEX "ProductAttributeValue_attributeId_numberValue_idx" ON "ProductAttributeValue"("attributeId", "numberValue");

-- CreateIndex
CREATE INDEX "ProductAttributeValue_attributeId_booleanValue_idx" ON "ProductAttributeValue"("attributeId", "booleanValue");

-- CreateIndex
CREATE UNIQUE INDEX "ProductAttributeValue_productId_attributeId_key" ON "ProductAttributeValue"("productId", "attributeId");

-- CreateIndex
CREATE INDEX "ProductAttributeOptionSelection_optionId_idx" ON "ProductAttributeOptionSelection"("optionId");

-- CreateIndex
CREATE INDEX "ProductOption_categoryAttributeId_idx" ON "ProductOption"("categoryAttributeId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOption_productId_name_key" ON "ProductOption"("productId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOption_productId_categoryAttributeId_key" ON "ProductOption"("productId", "categoryAttributeId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOption_id_productId_key" ON "ProductOption"("id", "productId");

-- CreateIndex
CREATE INDEX "ProductOptionValue_categoryAttributeOptionId_idx" ON "ProductOptionValue"("categoryAttributeOptionId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOptionValue_productOptionId_value_key" ON "ProductOptionValue"("productOptionId", "value");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOptionValue_productOptionId_categoryAttributeOptionI_key" ON "ProductOptionValue"("productOptionId", "categoryAttributeOptionId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductOptionValue_id_productOptionId_key" ON "ProductOptionValue"("id", "productOptionId");

-- CreateIndex
CREATE INDEX "ProductVariant_storeId_idx" ON "ProductVariant"("storeId");

-- CreateIndex
CREATE INDEX "ProductVariant_productId_isActive_stockQuantity_idx" ON "ProductVariant"("productId", "isActive", "stockQuantity");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_productId_combinationKey_key" ON "ProductVariant"("productId", "combinationKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_id_storeId_key" ON "ProductVariant"("id", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_id_productId_key" ON "ProductVariant"("id", "productId");

-- CreateIndex
CREATE INDEX "ProductVariantOptionValue_optionValueId_productOptionId_idx" ON "ProductVariantOptionValue"("optionValueId", "productOptionId");

-- CreateIndex
CREATE INDEX "ProductVariantOptionValue_productOptionId_idx" ON "ProductVariantOptionValue"("productOptionId");

-- CreateIndex
CREATE UNIQUE INDEX "SkuRegistry_productId_key" ON "SkuRegistry"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "SkuRegistry_variantId_key" ON "SkuRegistry"("variantId");

-- CreateIndex
CREATE UNIQUE INDEX "SkuRegistry_storeId_sku_key" ON "SkuRegistry"("storeId", "sku");

-- CreateIndex
CREATE INDEX "Collection_storeId_status_idx" ON "Collection"("storeId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Collection_storeId_slug_key" ON "Collection"("storeId", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "Collection_id_storeId_key" ON "Collection"("id", "storeId");

-- CreateIndex
CREATE INDEX "CollectionProduct_collectionId_position_idx" ON "CollectionProduct"("collectionId", "position");

-- CreateIndex
CREATE INDEX "CollectionProduct_productId_idx" ON "CollectionProduct"("productId");

-- CreateIndex
CREATE INDEX "StoreDesignVersion_createdByUserId_idx" ON "StoreDesignVersion"("createdByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreDesignVersion_storeId_versionNumber_key" ON "StoreDesignVersion"("storeId", "versionNumber");

-- CreateIndex
CREATE UNIQUE INDEX "StoreDesignVersion_id_storeId_key" ON "StoreDesignVersion"("id", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreSection_designVersionId_position_key" ON "StoreSection"("designVersionId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "Cart_userId_key" ON "Cart"("userId");

-- CreateIndex
CREATE INDEX "CartItem_productId_idx" ON "CartItem"("productId");

-- CreateIndex
CREATE INDEX "CartItem_variantId_productId_idx" ON "CartItem"("variantId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "CartItem_cartId_itemKey_key" ON "CartItem"("cartId", "itemKey");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutOrder_publicNumber_key" ON "CheckoutOrder"("publicNumber");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutOrder_successfulPaymentId_key" ON "CheckoutOrder"("successfulPaymentId");

-- CreateIndex
CREATE INDEX "CheckoutOrder_buyerId_createdAt_idx" ON "CheckoutOrder"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "CheckoutOrder_status_expiresAt_idx" ON "CheckoutOrder"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutOrder_buyerId_idempotencyKey_key" ON "CheckoutOrder"("buyerId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutOrder_id_buyerId_key" ON "CheckoutOrder"("id", "buyerId");

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutDeliverySnapshot_checkoutOrderId_key" ON "CheckoutDeliverySnapshot"("checkoutOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_publicNumber_key" ON "StoreOrder"("publicNumber");

-- CreateIndex
CREATE INDEX "StoreOrder_storeId_status_createdAt_idx" ON "StoreOrder"("storeId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "StoreOrder_buyerId_createdAt_idx" ON "StoreOrder"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "StoreOrder_status_shippedAt_idx" ON "StoreOrder"("status", "shippedAt");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_checkoutOrderId_storeId_key" ON "StoreOrder"("checkoutOrderId", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_checkoutOrderId_sequenceNumber_key" ON "StoreOrder"("checkoutOrderId", "sequenceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_id_storeId_key" ON "StoreOrder"("id", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_id_storeId_buyerId_key" ON "StoreOrder"("id", "storeId", "buyerId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreOrder_id_checkoutOrderId_key" ON "StoreOrder"("id", "checkoutOrderId");

-- CreateIndex
CREATE INDEX "OrderItem_storeOrderId_storeId_idx" ON "OrderItem"("storeOrderId", "storeId");

-- CreateIndex
CREATE INDEX "OrderItem_productId_storeId_idx" ON "OrderItem"("productId", "storeId");

-- CreateIndex
CREATE INDEX "OrderItem_variantId_productId_idx" ON "OrderItem"("variantId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_id_productId_key" ON "OrderItem"("id", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_publicNumber_key" ON "Payment"("publicNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "Payment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Payment_checkoutOrderId_status_idx" ON "Payment"("checkoutOrderId", "status");

-- CreateIndex
CREATE INDEX "Payment_status_processingAt_idx" ON "Payment"("status", "processingAt");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_id_checkoutOrderId_key" ON "Payment"("id", "checkoutOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAllocation_storeOrderId_key" ON "PaymentAllocation"("storeOrderId");

-- CreateIndex
CREATE INDEX "PaymentAllocation_storeId_status_idx" ON "PaymentAllocation"("storeId", "status");

-- CreateIndex
CREATE INDEX "PaymentAllocation_paymentId_checkoutOrderId_idx" ON "PaymentAllocation"("paymentId", "checkoutOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAllocation_paymentId_storeOrderId_key" ON "PaymentAllocation"("paymentId", "storeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAllocation_storeOrderId_checkoutOrderId_key" ON "PaymentAllocation"("storeOrderId", "checkoutOrderId");

-- CreateIndex
CREATE INDEX "PaymentAllocationStatusHistory_paymentAllocationId_createdA_idx" ON "PaymentAllocationStatusHistory"("paymentAllocationId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "PaymentAllocationStatusHistory_actorUserId_idx" ON "PaymentAllocationStatusHistory"("actorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Shipment_storeOrderId_key" ON "Shipment"("storeOrderId");

-- CreateIndex
CREATE INDEX "Shipment_status_shippedAt_idx" ON "Shipment"("status", "shippedAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrderCancellation_storeOrderId_key" ON "OrderCancellation"("storeOrderId");

-- CreateIndex
CREATE INDEX "OrderCancellation_initiatedByUserId_idx" ON "OrderCancellation"("initiatedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_publicNumber_key" ON "ReturnRequest"("publicNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_storeOrderId_key" ON "ReturnRequest"("storeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_disputeId_key" ON "ReturnRequest"("disputeId");

-- CreateIndex
CREATE INDEX "ReturnRequest_status_createdAt_idx" ON "ReturnRequest"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ReturnRequest_storeId_status_idx" ON "ReturnRequest"("storeId", "status");

-- CreateIndex
CREATE INDEX "ReturnRequest_buyerId_createdAt_idx" ON "ReturnRequest"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "ReturnRequest_approvedByUserId_idx" ON "ReturnRequest"("approvedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_storeOrderId_storeId_buyerId_key" ON "ReturnRequest"("storeOrderId", "storeId", "buyerId");

-- CreateIndex
CREATE UNIQUE INDEX "ReturnRequest_disputeId_storeOrderId_key" ON "ReturnRequest"("disputeId", "storeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_publicNumber_key" ON "Dispute"("publicNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_storeOrderId_key" ON "Dispute"("storeOrderId");

-- CreateIndex
CREATE INDEX "Dispute_status_createdAt_idx" ON "Dispute"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Dispute_storeId_status_idx" ON "Dispute"("storeId", "status");

-- CreateIndex
CREATE INDEX "Dispute_buyerId_createdAt_idx" ON "Dispute"("buyerId", "createdAt");

-- CreateIndex
CREATE INDEX "Dispute_assignedAdminId_status_idx" ON "Dispute"("assignedAdminId", "status");

-- CreateIndex
CREATE INDEX "Dispute_openedByUserId_idx" ON "Dispute"("openedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_id_storeOrderId_key" ON "Dispute"("id", "storeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_storeOrderId_storeId_buyerId_key" ON "Dispute"("storeOrderId", "storeId", "buyerId");

-- CreateIndex
CREATE INDEX "DisputeEvidence_disputeId_createdAt_id_idx" ON "DisputeEvidence"("disputeId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "DisputeEvidence_uploadedByUserId_idx" ON "DisputeEvidence"("uploadedByUserId");

-- CreateIndex
CREATE INDEX "DisputeEvidence_messageId_idx" ON "DisputeEvidence"("messageId");

-- CreateIndex
CREATE INDEX "OrderStatusHistory_storeOrderId_createdAt_id_idx" ON "OrderStatusHistory"("storeOrderId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "OrderStatusHistory_actorUserId_idx" ON "OrderStatusHistory"("actorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "InventoryMovement_operationKey_key" ON "InventoryMovement"("operationKey");

-- CreateIndex
CREATE INDEX "InventoryMovement_storeId_createdAt_id_idx" ON "InventoryMovement"("storeId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "InventoryMovement_productId_storeId_createdAt_idx" ON "InventoryMovement"("productId", "storeId", "createdAt");

-- CreateIndex
CREATE INDEX "InventoryMovement_variantId_storeId_createdAt_idx" ON "InventoryMovement"("variantId", "storeId", "createdAt");

-- CreateIndex
CREATE INDEX "InventoryMovement_orderItemId_idx" ON "InventoryMovement"("orderItemId");

-- CreateIndex
CREATE INDEX "InventoryMovement_actorUserId_idx" ON "InventoryMovement"("actorUserId");

-- CreateIndex
CREATE INDEX "IdempotencyRecord_status_lockedUntil_idx" ON "IdempotencyRecord"("status", "lockedUntil");

-- CreateIndex
CREATE INDEX "IdempotencyRecord_expiresAt_idx" ON "IdempotencyRecord"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyRecord_actorUserId_scope_key_key" ON "IdempotencyRecord"("actorUserId", "scope", "key");

-- CreateIndex
CREATE UNIQUE INDEX "ProductReview_verifiedOrderItemId_key" ON "ProductReview"("verifiedOrderItemId");

-- CreateIndex
CREATE INDEX "ProductReview_productId_status_createdAt_idx" ON "ProductReview"("productId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ProductReview_userId_createdAt_idx" ON "ProductReview"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ProductReview_moderatedByAdminId_idx" ON "ProductReview"("moderatedByAdminId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductReview_userId_productId_key" ON "ProductReview"("userId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductReview_verifiedOrderItemId_productId_key" ON "ProductReview"("verifiedOrderItemId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreReview_storeOrderId_key" ON "StoreReview"("storeOrderId");

-- CreateIndex
CREATE INDEX "StoreReview_storeId_status_createdAt_idx" ON "StoreReview"("storeId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "StoreReview_userId_createdAt_idx" ON "StoreReview"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "StoreReview_moderatedByAdminId_idx" ON "StoreReview"("moderatedByAdminId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreReview_storeOrderId_storeId_userId_key" ON "StoreReview"("storeOrderId", "storeId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewReply_productReviewId_key" ON "ReviewReply"("productReviewId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewReply_storeReviewId_key" ON "ReviewReply"("storeReviewId");

-- CreateIndex
CREATE INDEX "ReviewReply_storeId_createdAt_idx" ON "ReviewReply"("storeId", "createdAt");

-- CreateIndex
CREATE INDEX "ReviewReply_repliedByUserId_idx" ON "ReviewReply"("repliedByUserId");

-- CreateIndex
CREATE INDEX "ReviewReply_moderatedByAdminId_idx" ON "ReviewReply"("moderatedByAdminId");

-- CreateIndex
CREATE UNIQUE INDEX "ModerationReport_publicNumber_key" ON "ModerationReport"("publicNumber");

-- CreateIndex
CREATE INDEX "ModerationReport_status_createdAt_idx" ON "ModerationReport"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationReport_assignedAdminId_status_idx" ON "ModerationReport"("assignedAdminId", "status");

-- CreateIndex
CREATE INDEX "ModerationReport_reporterUserId_createdAt_idx" ON "ModerationReport"("reporterUserId", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationReport_productId_idx" ON "ModerationReport"("productId");

-- CreateIndex
CREATE INDEX "ModerationReport_storeId_idx" ON "ModerationReport"("storeId");

-- CreateIndex
CREATE INDEX "ModerationReport_productReviewId_idx" ON "ModerationReport"("productReviewId");

-- CreateIndex
CREATE INDEX "ModerationReport_storeReviewId_idx" ON "ModerationReport"("storeReviewId");

-- CreateIndex
CREATE INDEX "ModerationReport_reviewReplyId_idx" ON "ModerationReport"("reviewReplyId");

-- CreateIndex
CREATE INDEX "ModerationReport_messageId_idx" ON "ModerationReport"("messageId");

-- CreateIndex
CREATE INDEX "Conversation_buyerId_lastMessageAt_idx" ON "Conversation"("buyerId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Conversation_storeId_lastMessageAt_idx" ON "Conversation"("storeId", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_buyerId_storeId_key" ON "Conversation"("buyerId", "storeId");

-- CreateIndex
CREATE INDEX "ConversationReadState_lastReadMessageId_conversationId_idx" ON "ConversationReadState"("lastReadMessageId", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationReadState_conversationId_readerType_key" ON "ConversationReadState"("conversationId", "readerType");

-- CreateIndex
CREATE UNIQUE INDEX "Message_deduplicationKey_key" ON "Message"("deduplicationKey");

-- CreateIndex
CREATE INDEX "Message_conversationId_createdAt_id_idx" ON "Message"("conversationId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "Message_senderUserId_idx" ON "Message"("senderUserId");

-- CreateIndex
CREATE INDEX "Message_productId_idx" ON "Message"("productId");

-- CreateIndex
CREATE INDEX "Message_storeOrderId_idx" ON "Message"("storeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Message_id_conversationId_key" ON "Message"("id", "conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "MessageAttachment_messageId_position_key" ON "MessageAttachment"("messageId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_deduplicationKey_key" ON "Notification"("deduplicationKey");

-- CreateIndex
CREATE INDEX "Notification_recipientUserId_readAt_createdAt_idx" ON "Notification"("recipientUserId", "readAt", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_recipientUserId_context_createdAt_idx" ON "Notification"("recipientUserId", "context", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationPreference_userId_key" ON "NotificationPreference"("userId");

-- CreateIndex
CREATE INDEX "Favorite_userId_createdAt_idx" ON "Favorite"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Favorite_productId_idx" ON "Favorite"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "Favorite_userId_productId_key" ON "Favorite"("userId", "productId");

-- CreateIndex
CREATE INDEX "ComparisonList_categoryId_idx" ON "ComparisonList"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "ComparisonList_userId_categoryId_key" ON "ComparisonList"("userId", "categoryId");

-- CreateIndex
CREATE INDEX "ComparisonItem_productId_idx" ON "ComparisonItem"("productId");

-- CreateIndex
CREATE INDEX "ComparisonItem_selectedVariantId_productId_idx" ON "ComparisonItem"("selectedVariantId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "ComparisonItem_comparisonListId_productId_key" ON "ComparisonItem"("comparisonListId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "ComparisonItem_comparisonListId_position_key" ON "ComparisonItem"("comparisonListId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "AnalyticsEvent_deduplicationKey_key" ON "AnalyticsEvent"("deduplicationKey");

-- CreateIndex
CREATE INDEX "AnalyticsEvent_storeId_eventType_occurredAt_idx" ON "AnalyticsEvent"("storeId", "eventType", "occurredAt");

-- CreateIndex
CREATE INDEX "AnalyticsEvent_productId_eventType_occurredAt_idx" ON "AnalyticsEvent"("productId", "eventType", "occurredAt");

-- CreateIndex
CREATE INDEX "AnalyticsEvent_sessionId_occurredAt_idx" ON "AnalyticsEvent"("sessionId", "occurredAt");

-- CreateIndex
CREATE INDEX "AnalyticsEvent_variantId_productId_idx" ON "AnalyticsEvent"("variantId", "productId");

-- CreateIndex
CREATE INDEX "AnalyticsEvent_userId_idx" ON "AnalyticsEvent"("userId");

-- CreateIndex
CREATE INDEX "AdminAuditLog_adminId_createdAt_idx" ON "AdminAuditLog"("adminId", "createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_entityType_entityId_createdAt_idx" ON "AdminAuditLog"("entityType", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_requestId_idx" ON "AdminAuditLog"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformSetting_key_key" ON "PlatformSetting"("key");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEvent_idempotencyKey_key" ON "OutboxEvent"("idempotencyKey");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_availableAt_createdAt_idx" ON "OutboxEvent"("status", "availableAt", "createdAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_lockedAt_idx" ON "OutboxEvent"("status", "lockedAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_aggregateType_aggregateId_createdAt_idx" ON "OutboxEvent"("aggregateType", "aggregateId", "createdAt");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_blockedByAdminId_fkey" FOREIGN KEY ("blockedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthToken" ADD CONSTRAINT "AuthToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Store" ADD CONSTRAINT "Store_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Store" ADD CONSTRAINT "Store_reviewedByAdminId_fkey" FOREIGN KEY ("reviewedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Store" ADD CONSTRAINT "Store_primaryCategoryId_fkey" FOREIGN KEY ("primaryCategoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Store" ADD CONSTRAINT "Store_activePublishedDesignId_fkey" FOREIGN KEY ("activePublishedDesignId") REFERENCES "StoreDesignVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryAttribute" ADD CONSTRAINT "CategoryAttribute_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CategoryAttributeOption" ADD CONSTRAINT "CategoryAttributeOption_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "CategoryAttribute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductImage" ADD CONSTRAINT "ProductImage_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeValue" ADD CONSTRAINT "ProductAttributeValue_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeValue" ADD CONSTRAINT "ProductAttributeValue_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "CategoryAttribute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeOptionSelection" ADD CONSTRAINT "ProductAttributeOptionSelection_productAttributeValueId_fkey" FOREIGN KEY ("productAttributeValueId") REFERENCES "ProductAttributeValue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductAttributeOptionSelection" ADD CONSTRAINT "ProductAttributeOptionSelection_optionId_fkey" FOREIGN KEY ("optionId") REFERENCES "CategoryAttributeOption"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductOption" ADD CONSTRAINT "ProductOption_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductOption" ADD CONSTRAINT "ProductOption_categoryAttributeId_fkey" FOREIGN KEY ("categoryAttributeId") REFERENCES "CategoryAttribute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductOptionValue" ADD CONSTRAINT "ProductOptionValue_productOptionId_fkey" FOREIGN KEY ("productOptionId") REFERENCES "ProductOption"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductOptionValue" ADD CONSTRAINT "ProductOptionValue_categoryAttributeOptionId_fkey" FOREIGN KEY ("categoryAttributeOptionId") REFERENCES "CategoryAttributeOption"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_productId_storeId_fkey" FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariantOptionValue" ADD CONSTRAINT "ProductVariantOptionValue_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariantOptionValue" ADD CONSTRAINT "ProductVariantOptionValue_productOptionId_fkey" FOREIGN KEY ("productOptionId") REFERENCES "ProductOption"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariantOptionValue" ADD CONSTRAINT "ProductVariantOptionValue_optionValueId_productOptionId_fkey" FOREIGN KEY ("optionValueId", "productOptionId") REFERENCES "ProductOptionValue"("id", "productOptionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreSection" ADD CONSTRAINT "StoreSection_designVersionId_fkey" FOREIGN KEY ("designVersionId") REFERENCES "StoreDesignVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_cartId_fkey" FOREIGN KEY ("cartId") REFERENCES "Cart"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_variantId_productId_fkey" FOREIGN KEY ("variantId", "productId") REFERENCES "ProductVariant"("id", "productId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutOrder" ADD CONSTRAINT "CheckoutOrder_successfulPaymentId_fkey" FOREIGN KEY ("successfulPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutDeliverySnapshot" ADD CONSTRAINT "CheckoutDeliverySnapshot_checkoutOrderId_fkey" FOREIGN KEY ("checkoutOrderId") REFERENCES "CheckoutOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreOrder" ADD CONSTRAINT "StoreOrder_checkoutOrderId_buyerId_fkey" FOREIGN KEY ("checkoutOrderId", "buyerId") REFERENCES "CheckoutOrder"("id", "buyerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreOrder" ADD CONSTRAINT "StoreOrder_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreOrder" ADD CONSTRAINT "StoreOrder_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_storeOrderId_storeId_fkey" FOREIGN KEY ("storeOrderId", "storeId") REFERENCES "StoreOrder"("id", "storeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_storeId_fkey" FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variantId_productId_fkey" FOREIGN KEY ("variantId", "productId") REFERENCES "ProductVariant"("id", "productId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_checkoutOrderId_fkey" FOREIGN KEY ("checkoutOrderId") REFERENCES "CheckoutOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_paymentId_checkoutOrderId_fkey" FOREIGN KEY ("paymentId", "checkoutOrderId") REFERENCES "Payment"("id", "checkoutOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_storeOrderId_checkoutOrderId_fkey" FOREIGN KEY ("storeOrderId", "checkoutOrderId") REFERENCES "StoreOrder"("id", "checkoutOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocation" ADD CONSTRAINT "PaymentAllocation_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocationStatusHistory" ADD CONSTRAINT "PaymentAllocationStatusHistory_paymentAllocationId_fkey" FOREIGN KEY ("paymentAllocationId") REFERENCES "PaymentAllocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentAllocationStatusHistory" ADD CONSTRAINT "PaymentAllocationStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Shipment" ADD CONSTRAINT "Shipment_storeOrderId_fkey" FOREIGN KEY ("storeOrderId") REFERENCES "StoreOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderCancellation" ADD CONSTRAINT "OrderCancellation_storeOrderId_fkey" FOREIGN KEY ("storeOrderId") REFERENCES "StoreOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderCancellation" ADD CONSTRAINT "OrderCancellation_initiatedByUserId_fkey" FOREIGN KEY ("initiatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_storeOrderId_storeId_buyerId_fkey" FOREIGN KEY ("storeOrderId", "storeId", "buyerId") REFERENCES "StoreOrder"("id", "storeId", "buyerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_disputeId_storeOrderId_fkey" FOREIGN KEY ("disputeId", "storeOrderId") REFERENCES "Dispute"("id", "storeOrderId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReturnRequest" ADD CONSTRAINT "ReturnRequest_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_storeOrderId_storeId_buyerId_fkey" FOREIGN KEY ("storeOrderId", "storeId", "buyerId") REFERENCES "StoreOrder"("id", "storeId", "buyerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_openedByUserId_fkey" FOREIGN KEY ("openedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_assignedAdminId_fkey" FOREIGN KEY ("assignedAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DisputeEvidence" ADD CONSTRAINT "DisputeEvidence_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderStatusHistory" ADD CONSTRAINT "OrderStatusHistory_storeOrderId_fkey" FOREIGN KEY ("storeOrderId") REFERENCES "StoreOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderStatusHistory" ADD CONSTRAINT "OrderStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_productId_storeId_fkey" FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_variantId_storeId_fkey" FOREIGN KEY ("variantId", "storeId") REFERENCES "ProductVariant"("id", "storeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdempotencyRecord" ADD CONSTRAINT "IdempotencyRecord_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_verifiedOrderItemId_productId_fkey" FOREIGN KEY ("verifiedOrderItemId", "productId") REFERENCES "OrderItem"("id", "productId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_moderatedByAdminId_fkey" FOREIGN KEY ("moderatedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_storeOrderId_storeId_userId_fkey" FOREIGN KEY ("storeOrderId", "storeId", "userId") REFERENCES "StoreOrder"("id", "storeId", "buyerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_moderatedByAdminId_fkey" FOREIGN KEY ("moderatedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_repliedByUserId_fkey" FOREIGN KEY ("repliedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_productReviewId_fkey" FOREIGN KEY ("productReviewId") REFERENCES "ProductReview"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_storeReviewId_fkey" FOREIGN KEY ("storeReviewId") REFERENCES "StoreReview"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_moderatedByAdminId_fkey" FOREIGN KEY ("moderatedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reporterUserId_fkey" FOREIGN KEY ("reporterUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_assignedAdminId_fkey" FOREIGN KEY ("assignedAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_productReviewId_fkey" FOREIGN KEY ("productReviewId") REFERENCES "ProductReview"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_storeReviewId_fkey" FOREIGN KEY ("storeReviewId") REFERENCES "StoreReview"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reviewReplyId_fkey" FOREIGN KEY ("reviewReplyId") REFERENCES "ReviewReply"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ConversationReadState" ADD CONSTRAINT "ConversationReadState_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ConversationReadState" ADD CONSTRAINT "ConversationReadState_lastReadMessageId_conversationId_fkey" FOREIGN KEY ("lastReadMessageId", "conversationId") REFERENCES "Message"("id", "conversationId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_storeOrderId_fkey" FOREIGN KEY ("storeOrderId") REFERENCES "StoreOrder"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Favorite" ADD CONSTRAINT "Favorite_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComparisonList" ADD CONSTRAINT "ComparisonList_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComparisonList" ADD CONSTRAINT "ComparisonList_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComparisonItem" ADD CONSTRAINT "ComparisonItem_comparisonListId_fkey" FOREIGN KEY ("comparisonListId") REFERENCES "ComparisonList"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComparisonItem" ADD CONSTRAINT "ComparisonItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ComparisonItem" ADD CONSTRAINT "ComparisonItem_selectedVariantId_productId_fkey" FOREIGN KEY ("selectedVariantId", "productId") REFERENCES "ProductVariant"("id", "productId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_productId_storeId_fkey" FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_variantId_productId_fkey" FOREIGN KEY ("variantId", "productId") REFERENCES "ProductVariant"("id", "productId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AdminAuditLog" ADD CONSTRAINT "AdminAuditLog_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_updatedByAdminId_fkey" FOREIGN KEY ("updatedByAdminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Identity/catalog constraints. Apply after Prisma's generated tables and FKs.
-- The initial migration creates citext BEFORE the generated User table.

ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_expiry_check"
  CHECK ("expiresAt" > "createdAt");
ALTER TABLE "AuthToken" ADD CONSTRAINT "AuthToken_expiry_check"
  CHECK ("expiresAt" > "createdAt");
ALTER TABLE "Store" ADD CONSTRAINT "Store_low_stock_check"
  CHECK ("lowStockThreshold" >= 0);
ALTER TABLE "Category" ADD CONSTRAINT "Category_sort_parent_check"
  CHECK ("sortOrder" >= 0 AND ("parentId" IS NULL OR "parentId" <> "id"));
ALTER TABLE "CategoryAttribute" ADD CONSTRAINT "CategoryAttribute_display_order_check"
  CHECK ("displayOrder" >= 0);
ALTER TABLE "CategoryAttributeOption" ADD CONSTRAINT "CategoryAttributeOption_sort_order_check"
  CHECK ("sortOrder" >= 0);
ALTER TABLE "Product" ADD CONSTRAINT "Product_price_check"
  CHECK ("priceMinor" >= 0 AND ("salePriceMinor" IS NULL OR
    ("salePriceMinor" >= 0 AND "salePriceMinor" < "priceMinor")));
ALTER TABLE "Product" ADD CONSTRAINT "Product_currency_check"
  CHECK ("currency" = 'UAH');
ALTER TABLE "Product" ADD CONSTRAINT "Product_stock_mode_check"
  CHECK (("hasVariants" AND "stockQuantity" IS NULL) OR
    (NOT "hasVariants" AND "stockQuantity" IS NOT NULL AND "stockQuantity" >= 0));
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_stock_price_check"
  CHECK ("stockQuantity" >= 0 AND
    ("priceOverrideMinor" IS NULL OR "priceOverrideMinor" >= 0) AND
    ("salePriceOverrideMinor" IS NULL OR "salePriceOverrideMinor" >= 0));
ALTER TABLE "ProductImage" ADD CONSTRAINT "ProductImage_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "ProductOption" ADD CONSTRAINT "ProductOption_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "ProductOptionValue" ADD CONSTRAINT "ProductOptionValue_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "CollectionProduct" ADD CONSTRAINT "CollectionProduct_position_check"
  CHECK ("position" >= 0);
ALTER TABLE "StoreDesignVersion" ADD CONSTRAINT "StoreDesignVersion_state_check"
  CHECK ("versionNumber" > 0 AND jsonb_typeof("globalConfig") = 'object' AND
    ("status" <> 'PUBLISHED' OR "publishedAt" IS NOT NULL));
ALTER TABLE "StoreSection" ADD CONSTRAINT "StoreSection_config_position_check"
  CHECK ("position" >= 0 AND jsonb_typeof("config") = 'object');
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_exactly_one_target_check"
  CHECK (num_nonnulls("productId", "variantId") = 1);
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_normalized_sku_check"
  CHECK (length("sku") BETWEEN 1 AND 100 AND "sku" = btrim("sku") AND "sku" = upper("sku"));

-- Composite FKs close ownership gaps without relying on a trigger's snapshot.
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_product_store_fkey"
  FOREIGN KEY ("productId", "storeId") REFERENCES "Product"("id", "storeId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;
ALTER TABLE "SkuRegistry" ADD CONSTRAINT "SkuRegistry_variant_store_fkey"
  FOREIGN KEY ("variantId", "storeId") REFERENCES "ProductVariant"("id", "storeId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;
ALTER TABLE "Store" ADD CONSTRAINT "Store_active_design_store_fkey"
  FOREIGN KEY ("activePublishedDesignId", "id") REFERENCES "StoreDesignVersion"("id", "storeId")
  ON UPDATE NO ACTION ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;

CREATE UNIQUE INDEX "ProductImage_one_primary_idx" ON "ProductImage"("productId") WHERE "isPrimary";
CREATE UNIQUE INDEX "StoreDesignVersion_one_draft_idx" ON "StoreDesignVersion"("storeId") WHERE "status" = 'DRAFT';
CREATE UNIQUE INDEX "StoreDesignVersion_one_published_idx" ON "StoreDesignVersion"("storeId") WHERE "status" = 'PUBLISHED';

-- Parent identity cannot be moved between stores/products after creation in V1.
-- Labels, prices, quantities, canonical links and draft configuration remain editable.
CREATE FUNCTION catalog_preserve_parent_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE field_name text;
BEGIN
  FOREACH field_name IN ARRAY TG_ARGV LOOP
    IF to_jsonb(NEW) -> field_name IS DISTINCT FROM to_jsonb(OLD) -> field_name THEN
      RAISE EXCEPTION '%: parent identity % is immutable', TG_TABLE_NAME, field_name
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Store_owner_immutable" BEFORE UPDATE ON "Store"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('ownerId');
CREATE TRIGGER "Product_store_immutable" BEFORE UPDATE ON "Product"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId');
CREATE TRIGGER "ProductVariant_parent_immutable" BEFORE UPDATE ON "ProductVariant"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId', 'storeId');
CREATE TRIGGER "CategoryAttribute_category_immutable" BEFORE UPDATE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('categoryId');
CREATE TRIGGER "CategoryAttributeOption_attribute_immutable" BEFORE UPDATE ON "CategoryAttributeOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('attributeId');
CREATE TRIGGER "ProductAttributeValue_parent_immutable" BEFORE UPDATE ON "ProductAttributeValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId', 'attributeId');
CREATE TRIGGER "ProductAttributeOptionSelection_parent_immutable" BEFORE UPDATE ON "ProductAttributeOptionSelection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productAttributeValueId', 'optionId');
CREATE TRIGGER "ProductOption_parent_immutable" BEFORE UPDATE ON "ProductOption"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productId');
CREATE TRIGGER "ProductOptionValue_parent_immutable" BEFORE UPDATE ON "ProductOptionValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('productOptionId');
CREATE TRIGGER "ProductVariantOptionValue_parent_immutable" BEFORE UPDATE ON "ProductVariantOptionValue"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('variantId', 'productOptionId');
CREATE TRIGGER "SkuRegistry_target_immutable" BEFORE UPDATE ON "SkuRegistry"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId', 'productId', 'variantId');
CREATE TRIGGER "Collection_store_immutable" BEFORE UPDATE ON "Collection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId');
CREATE TRIGGER "CollectionProduct_parent_immutable" BEFORE UPDATE ON "CollectionProduct"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('collectionId', 'productId');
CREATE TRIGGER "StoreDesignVersion_identity_immutable" BEFORE UPDATE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('storeId', 'versionNumber', 'createdByUserId');
CREATE TRIGGER "StoreSection_parent_immutable" BEFORE UPDATE ON "StoreSection"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_parent_identity('designVersionId');

CREATE FUNCTION catalog_preserve_used_attribute_type() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."type" IS DISTINCT FROM OLD."type" AND (
    EXISTS (SELECT 1 FROM "ProductAttributeValue" WHERE "attributeId" = OLD."id") OR
    EXISTS (SELECT 1 FROM "ProductOption" WHERE "categoryAttributeId" = OLD."id")
  ) THEN
    RAISE EXCEPTION 'CategoryAttribute.type cannot change after use' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CategoryAttribute_type_immutable_after_use" BEFORE UPDATE ON "CategoryAttribute"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_used_attribute_type();

CREATE FUNCTION catalog_check_collection_product() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "Collection" c JOIN "Product" p ON p."storeId" = c."storeId"
    WHERE c."id" = NEW."collectionId" AND p."id" = NEW."productId"
  ) THEN
    RAISE EXCEPTION 'Collection and Product must belong to the same Store' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CollectionProduct_same_store" BEFORE INSERT OR UPDATE ON "CollectionProduct"
  FOR EACH ROW EXECUTE FUNCTION catalog_check_collection_product();

-- Validate the final state of exactly one product, not the entire catalog.
-- Child writes lock the Product before changing data, serializing these invariants
-- with concurrent category/mode/base-price changes on the parent.
CREATE FUNCTION catalog_assert_product(product_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE p "Product"%ROWTYPE;
BEGIN
  SELECT * INTO p FROM "Product" WHERE "id" = product_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF NOT p."hasVariants" AND NOT EXISTS (
    SELECT 1 FROM "SkuRegistry" WHERE "productId" = p."id"
  ) THEN
    RAISE EXCEPTION 'Simple Product must have one SkuRegistry entry at commit' USING ERRCODE = '23514';
  END IF;
  IF p."hasVariants" AND EXISTS (SELECT 1 FROM "SkuRegistry" WHERE "productId" = p."id") THEN
    RAISE EXCEPTION 'Variant Product cannot own a simple-product SKU' USING ERRCODE = '23514';
  END IF;
  IF NOT p."hasVariants" AND EXISTS (SELECT 1 FROM "ProductVariant" WHERE "productId" = p."id") THEN
    RAISE EXCEPTION 'Simple Product cannot have ProductVariant rows' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductVariant" v WHERE v."productId" = p."id"
      AND (NOT EXISTS (SELECT 1 FROM "SkuRegistry" s WHERE s."variantId" = v."id") OR
        (v."salePriceOverrideMinor" IS NOT NULL AND
         v."salePriceOverrideMinor" >= coalesce(v."priceOverrideMinor", p."priceMinor")))
  ) THEN
    RAISE EXCEPTION 'Variant requires a SKU and sale price below effective regular price' USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "ProductAttributeValue" av
    JOIN "CategoryAttribute" a ON a."id" = av."attributeId"
    WHERE av."productId" = p."id" AND (
      a."categoryId" <> p."categoryId" OR
      CASE a."type"
        WHEN 'TEXT' THEN av."textValue" IS NULL OR av."numberValue" IS NOT NULL OR av."booleanValue" IS NOT NULL
        WHEN 'NUMBER' THEN av."numberValue" IS NULL OR av."textValue" IS NOT NULL OR av."booleanValue" IS NOT NULL
        WHEN 'BOOLEAN' THEN av."booleanValue" IS NULL OR av."textValue" IS NOT NULL OR av."numberValue" IS NOT NULL
        ELSE num_nonnulls(av."textValue", av."numberValue", av."booleanValue") <> 0
      END OR
      (a."type" = 'SELECT' AND (SELECT count(*) FROM "ProductAttributeOptionSelection" s
        WHERE s."productAttributeValueId" = av."id") <> 1) OR
      (a."type" NOT IN ('SELECT', 'MULTISELECT') AND EXISTS (
        SELECT 1 FROM "ProductAttributeOptionSelection" s WHERE s."productAttributeValueId" = av."id"))
    )
  ) THEN
    RAISE EXCEPTION 'Product attribute category, scalar type or SELECT cardinality is invalid' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductAttributeValue" av
    JOIN "ProductAttributeOptionSelection" s ON s."productAttributeValueId" = av."id"
    JOIN "CategoryAttributeOption" ao ON ao."id" = s."optionId"
    WHERE av."productId" = p."id" AND ao."attributeId" <> av."attributeId"
  ) THEN
    RAISE EXCEPTION 'Selected attribute option belongs to another attribute' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductOption" po
    JOIN "CategoryAttribute" a ON a."id" = po."categoryAttributeId"
    WHERE po."productId" = p."id" AND
      (a."categoryId" <> p."categoryId" OR a."type" NOT IN ('SELECT', 'MULTISELECT'))
  ) THEN
    RAISE EXCEPTION 'Canonical variant attribute must be SELECT/MULTISELECT in the Product category' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductOption" po JOIN "ProductOptionValue" ov ON ov."productOptionId" = po."id"
    LEFT JOIN "CategoryAttributeOption" ao ON ao."id" = ov."categoryAttributeOptionId"
    WHERE po."productId" = p."id" AND (
      (po."categoryAttributeId" IS NULL) <> (ov."categoryAttributeOptionId" IS NULL) OR
      (po."categoryAttributeId" IS NOT NULL AND ao."attributeId" IS DISTINCT FROM po."categoryAttributeId")
    )
  ) THEN
    RAISE EXCEPTION 'Variant option value must map to its parent canonical attribute' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ProductVariant" v
    JOIN "ProductVariantOptionValue" vv ON vv."variantId" = v."id"
    JOIN "ProductOption" po ON po."id" = vv."productOptionId"
    WHERE v."productId" = p."id" AND po."productId" <> p."id"
  ) THEN
    RAISE EXCEPTION 'Variant and ProductOption must belong to the same Product' USING ERRCODE = '23514';
  END IF;
END;
$$;

-- One trigger function supplies both eager parent locking and deferred validation.
CREATE FUNCTION catalog_product_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE payload jsonb; product_id uuid; attribute_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN payload := to_jsonb(OLD); ELSE payload := to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME = 'ProductVariant' AND TG_OP = 'UPDATE' AND
    (to_jsonb(NEW) - ARRAY['stockQuantity', 'isActive', 'updatedAt']) IS NOT DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['stockQuantity', 'isActive', 'updatedAt']) THEN
    -- Inventory updates already satisfy row CHECKs and need no catalog-wide work.
    IF TG_ARGV[0] = 'lock' THEN RETURN NEW; END IF;
    RETURN NULL;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'Product' THEN
      product_id := (payload ->> 'id')::uuid;
      IF TG_OP = 'UPDATE' AND NEW."categoryId" = OLD."categoryId"
        AND NEW."hasVariants" = OLD."hasVariants" AND NEW."priceMinor" = OLD."priceMinor" THEN
        RETURN NULL;
      END IF;
    WHEN 'ProductVariant' THEN product_id := (payload ->> 'productId')::uuid;
    WHEN 'ProductAttributeValue' THEN
      product_id := (payload ->> 'productId')::uuid;
      attribute_id := (payload ->> 'attributeId')::uuid;
    WHEN 'ProductOption' THEN
      product_id := (payload ->> 'productId')::uuid;
      attribute_id := (payload ->> 'categoryAttributeId')::uuid;
    WHEN 'ProductOptionValue' THEN
      SELECT "productId" INTO product_id FROM "ProductOption" WHERE "id" = (payload ->> 'productOptionId')::uuid;
    WHEN 'ProductAttributeOptionSelection' THEN
      SELECT "productId" INTO product_id FROM "ProductAttributeValue" WHERE "id" = (payload ->> 'productAttributeValueId')::uuid;
    WHEN 'ProductVariantOptionValue' THEN
      SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = (payload ->> 'variantId')::uuid;
    WHEN 'SkuRegistry' THEN
      product_id := (payload ->> 'productId')::uuid;
      IF product_id IS NULL THEN
        SELECT "productId" INTO product_id FROM "ProductVariant" WHERE "id" = (payload ->> 'variantId')::uuid;
      END IF;
    ELSE RAISE EXCEPTION 'Unexpected catalog product trigger table %', TG_TABLE_NAME;
  END CASE;
  IF TG_ARGV[0] = 'lock' THEN
    -- FOR SHARE prevents a concurrent CategoryAttribute.type rewrite during first use.
    IF attribute_id IS NOT NULL THEN
      PERFORM 1 FROM "CategoryAttribute" WHERE "id" = attribute_id FOR SHARE;
    END IF;
    IF product_id IS NOT NULL THEN
      PERFORM 1 FROM "Product" WHERE "id" = product_id FOR UPDATE;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF product_id IS NOT NULL THEN PERFORM catalog_assert_product(product_id); END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "Product_catalog_commit_guard"
  AFTER INSERT OR UPDATE ON "Product" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_product_guard('check');

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['ProductVariant', 'ProductAttributeValue',
    'ProductAttributeOptionSelection', 'ProductOption', 'ProductOptionValue',
    'ProductVariantOptionValue', 'SkuRegistry'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION catalog_product_guard(''lock'')',
      table_name || '_catalog_parent_lock', table_name);
    EXECUTE format('CREATE CONSTRAINT TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION catalog_product_guard(''check'')',
      table_name || '_catalog_commit_guard', table_name);
  END LOOP;
END;
$$;

CREATE FUNCTION catalog_lock_design_store() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM "Store" WHERE "id" = OLD."storeId" FOR UPDATE;
    RETURN OLD;
  END IF;
  PERFORM 1 FROM "Store" WHERE "id" = NEW."storeId" FOR UPDATE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreDesignVersion_store_lock" BEFORE INSERT OR UPDATE OR DELETE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_lock_design_store();

CREATE FUNCTION catalog_assert_store_design() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE store_id uuid; active_design_id uuid; published_design_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'Store' THEN
    store_id := NEW."id";
  ELSIF TG_OP = 'DELETE' THEN
    store_id := OLD."storeId";
  ELSE
    store_id := NEW."storeId";
  END IF;
  SELECT "activePublishedDesignId" INTO active_design_id FROM "Store" WHERE "id" = store_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT "id" INTO published_design_id FROM "StoreDesignVersion"
    WHERE "storeId" = store_id AND "status" = 'PUBLISHED';
  IF active_design_id IS DISTINCT FROM published_design_id THEN
    RAISE EXCEPTION 'Store pointer must identify its sole PUBLISHED design at commit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "Store_active_design_commit_guard"
  AFTER INSERT OR UPDATE ON "Store" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_assert_store_design();
CREATE CONSTRAINT TRIGGER "StoreDesignVersion_active_pointer_commit_guard"
  AFTER INSERT OR UPDATE OR DELETE ON "StoreDesignVersion" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION catalog_assert_store_design();

CREATE FUNCTION catalog_preserve_published_design() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Published/archived design history cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') OR
      (OLD."status" = 'ARCHIVED' AND NEW."status" <> 'ARCHIVED') OR NEW."status" = 'DRAFT' THEN
      RAISE EXCEPTION 'Published design content is immutable; only archiving is allowed' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreDesignVersion_published_immutable" BEFORE UPDATE OR DELETE ON "StoreDesignVersion"
  FOR EACH ROW EXECUTE FUNCTION catalog_preserve_published_design();

CREATE FUNCTION catalog_require_draft_section() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE design_id uuid; design_status "StoreDesignStatus";
BEGIN
  IF TG_OP = 'DELETE' THEN design_id := OLD."designVersionId";
  ELSE design_id := NEW."designVersionId"; END IF;
  SELECT "status" INTO design_status FROM "StoreDesignVersion" WHERE "id" = design_id FOR UPDATE;
  IF FOUND AND design_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Store sections can change only in DRAFT designs' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "StoreSection_draft_only" BEFORE INSERT OR UPDATE OR DELETE ON "StoreSection"
  FOR EACH ROW EXECUTE FUNCTION catalog_require_draft_section();


-- Commerce integrity additions to the generated initial migration.
-- Stable status transitions and authorization remain domain-service operations.
-- Multirow financial checks are deferred so checkout/refund can be one transaction.

ALTER TABLE "CartItem"
  ADD CONSTRAINT "CartItem_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "CartItem_canonical_item_key" CHECK (
    "itemKey" = CASE WHEN "variantId" IS NULL
      THEN 'product:' || "productId"::text ELSE 'variant:' || "variantId"::text END
  );

ALTER TABLE "CheckoutOrder"
  ADD CONSTRAINT "CheckoutOrder_amount_currency_version" CHECK (
    "totalAmountMinor" >= 0 AND "currency" = 'UAH' AND "version" >= 0
  ),
  ADD CONSTRAINT "CheckoutOrder_expiry" CHECK ("expiresAt" > "createdAt"),
  ADD CONSTRAINT "CheckoutOrder_paid_fields" CHECK (
    ("status" = 'PAID' AND "paidAt" IS NOT NULL AND "successfulPaymentId" IS NOT NULL)
    OR ("status" <> 'PAID' AND "paidAt" IS NULL AND "successfulPaymentId" IS NULL)
  ),
  ADD CONSTRAINT "CheckoutOrder_successful_payment_checkout_fk"
    FOREIGN KEY ("successfulPaymentId", "id")
    REFERENCES "Payment" ("id", "checkoutOrderId")
    ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE "CheckoutDeliverySnapshot"
  ADD CONSTRAINT "CheckoutDeliverySnapshot_destination_required" CHECK (
    ("deliveryMethod" = 'BRANCH' AND COALESCE(length(btrim("branchNumber")), 0) > 0)
    OR ("deliveryMethod" = 'COURIER' AND COALESCE(length(btrim("addressLine")), 0) > 0)
  ),
  ADD CONSTRAINT "CheckoutDeliverySnapshot_recipient_required" CHECK (
    length(btrim("recipientFirstName")) > 0 AND length(btrim("recipientLastName")) > 0
    AND length(btrim("recipientPhone")) > 0 AND length(btrim("recipientEmail")) > 0
    AND length(btrim("city")) > 0 AND length(btrim("requestedCarrier")) > 0
  );

ALTER TABLE "StoreOrder"
  ADD CONSTRAINT "StoreOrder_financial_snapshot" CHECK (
    "itemsSubtotalMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
    AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH'
    AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "itemsSubtotalMinor"::numeric
    AND "platformFeeMinor"::numeric = floor(("itemsSubtotalMinor"::numeric * "commissionRateBps" + 5000) / 10000)
  ),
  ADD CONSTRAINT "StoreOrder_sequence_version" CHECK ("sequenceNumber" > 0 AND "version" >= 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_financial_snapshot" CHECK (
    "quantity" > 0 AND "unitPriceMinor" >= 0 AND "regularUnitPriceMinor" >= "unitPriceMinor"
    AND "discountMinor" >= 0 AND "lineTotalMinor" >= 0 AND "currency" = 'UAH'
    AND "discountMinor"::numeric = "regularUnitPriceMinor"::numeric - "unitPriceMinor"::numeric
    AND "lineTotalMinor"::numeric = "unitPriceMinor"::numeric * "quantity"::numeric
  ),
  ADD CONSTRAINT "OrderItem_selected_options_object" CHECK (jsonb_typeof("selectedOptions") = 'object');

ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_amount_currency_version" CHECK (
    "totalAmountMinor" >= 0 AND "currency" = 'UAH' AND "version" >= 0
    AND length(btrim("provider")) > 0 AND length(btrim("idempotencyKey")) > 0
  ),
  ADD CONSTRAINT "Payment_paid_at_status" CHECK (
    ("status" IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')) = ("paidAt" IS NOT NULL)
  );

-- paidAt remains non-null through refunds, so refunding cannot permit a second capture.
CREATE UNIQUE INDEX "Payment_one_successful_attempt"
  ON "Payment" ("checkoutOrderId") WHERE "paidAt" IS NOT NULL;
CREATE UNIQUE INDEX "Payment_provider_external_id_unique"
  ON "Payment" ("provider", "providerPaymentId") WHERE "providerPaymentId" IS NOT NULL;

ALTER TABLE "PaymentAllocation"
  ADD CONSTRAINT "PaymentAllocation_store_order_store_fk"
    FOREIGN KEY ("storeOrderId", "storeId") REFERENCES "StoreOrder" ("id", "storeId")
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "PaymentAllocation_financial_snapshot" CHECK (
    "grossAmountMinor" >= 0 AND "platformFeeMinor" >= 0 AND "sellerAmountMinor" >= 0
    AND "commissionRateBps" BETWEEN 0 AND 10000 AND "currency" = 'UAH' AND "version" >= 0
    AND "platformFeeMinor"::numeric + "sellerAmountMinor"::numeric = "grossAmountMinor"::numeric
    AND "platformFeeMinor"::numeric = floor(("grossAmountMinor"::numeric * "commissionRateBps" + 5000) / 10000)
  );
-- Same-checkout FKs for payment and order are generated from the Prisma composites.

ALTER TABLE "Shipment"
  ADD CONSTRAINT "Shipment_tracking_requires_carrier" CHECK (
    "trackingNumber" IS NULL OR
    (length(btrim("trackingNumber")) > 0 AND COALESCE(length(btrim("carrier")), 0) > 0)
  ),
  ADD CONSTRAINT "Shipment_shipped_fields" CHECK (
    "status" = 'PENDING' OR
    (COALESCE(length(btrim("carrier")), 0) > 0 AND COALESCE(length(btrim("trackingNumber")), 0) > 0 AND "shippedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "Shipment_received_fields" CHECK (
    "status" <> 'RECEIVED_CONFIRMED' OR "receivedConfirmedAt" IS NOT NULL
  );
CREATE UNIQUE INDEX "Shipment_carrier_tracking_unique"
  ON "Shipment" ("carrier", "trackingNumber") WHERE "trackingNumber" IS NOT NULL;

ALTER TABLE "OrderCancellation"
  ADD CONSTRAINT "OrderCancellation_previous_status" CHECK ("previousStatus" IN ('PAID', 'CONFIRMED', 'PROCESSING')),
  ADD CONSTRAINT "OrderCancellation_actor" CHECK (("initiatedByType" = 'SYSTEM') = ("initiatedByUserId" IS NULL));

ALTER TABLE "ReturnRequest"
  ADD CONSTRAINT "ReturnRequest_other_comment" CHECK ("reason" <> 'OTHER' OR COALESCE(length(btrim("comment")), 0) > 0),
  ADD CONSTRAINT "ReturnRequest_version" CHECK ("version" >= 0),
  ADD CONSTRAINT "ReturnRequest_return_tracking_pair" CHECK (
    "returnTrackingNumber" IS NULL OR
    (length(btrim("returnTrackingNumber")) > 0 AND COALESCE(length(btrim("returnCarrier")), 0) > 0)
  ),
  ADD CONSTRAINT "ReturnRequest_refund_requires_receipt" CHECK (
    "status" <> 'REFUNDED' OR ("returnReceivedAt" IS NOT NULL AND "refundedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "ReturnRequest_restock_requires_receipt" CHECK (
    ("restockDecision" = 'PENDING' OR "returnReceivedAt" IS NOT NULL)
    AND ("restockedAt" IS NULL OR ("restockDecision" = 'RESTOCK' AND "returnReceivedAt" IS NOT NULL))
  );

ALTER TABLE "Dispute"
  ADD CONSTRAINT "Dispute_resolution_state" CHECK (
    ("status" = 'RESOLVED' AND "decision" IS NOT NULL AND "resolvedAt" IS NOT NULL
      AND COALESCE(length(btrim("decisionReason")), 0) > 0)
    OR ("status" <> 'RESOLVED' AND "decision" IS NULL AND "resolvedAt" IS NULL)
  ),
  ADD CONSTRAINT "Dispute_return_decision" CHECK (
    NOT "returnRequired" OR ("decision" IS NOT NULL AND "decision" = 'BUYER')
  ),
  ADD CONSTRAINT "Dispute_description_version" CHECK (length(btrim("description")) > 0 AND "version" >= 0);

ALTER TABLE "DisputeEvidence"
  ADD CONSTRAINT "DisputeEvidence_content_required" CHECK (
    "messageId" IS NOT NULL OR COALESCE(length(btrim("imageUrl")), 0) > 0
    OR COALESCE(length(btrim("storageKey")), 0) > 0 OR COALESCE(length(btrim("description")), 0) > 0
  );

ALTER TABLE "OrderStatusHistory"
  ADD CONSTRAINT "OrderStatusHistory_actor" CHECK (("actorType" = 'SYSTEM') = ("actorUserId" IS NULL)),
  ADD CONSTRAINT "OrderStatusHistory_changed" CHECK ("fromStatus" IS NULL OR "fromStatus" <> "toStatus");
ALTER TABLE "PaymentAllocationStatusHistory"
  ADD CONSTRAINT "PaymentAllocationStatusHistory_actor" CHECK (("actorType" = 'SYSTEM') = ("actorUserId" IS NULL)),
  ADD CONSTRAINT "PaymentAllocationStatusHistory_changed" CHECK ("fromStatus" IS NULL OR "fromStatus" <> "toStatus");

ALTER TABLE "InventoryMovement"
  ADD CONSTRAINT "InventoryMovement_exactly_one_target" CHECK (("productId" IS NOT NULL)::integer + ("variantId" IS NOT NULL)::integer = 1),
  ADD CONSTRAINT "InventoryMovement_balance" CHECK (
    "quantityBefore" >= 0 AND "quantityAfter" >= 0
    AND "quantityAfter"::numeric = "quantityBefore"::numeric + "quantityDelta"::numeric
  ),
  ADD CONSTRAINT "InventoryMovement_reason_direction" CHECK (
    ("reason" = 'INITIAL_STOCK' AND "quantityBefore" = 0 AND "quantityDelta" >= 0)
    OR ("reason" = 'SELLER_ADJUSTMENT' AND "quantityDelta" <> 0)
    OR ("reason" = 'PAYMENT_CAPTURE' AND "quantityDelta" < 0 AND "orderItemId" IS NOT NULL)
    OR ("reason" IN ('ORDER_CANCELLATION', 'RETURN_RESTOCK') AND "quantityDelta" > 0 AND "orderItemId" IS NOT NULL)
  ),
  ADD CONSTRAINT "InventoryMovement_operation_key" CHECK (length(btrim("operationKey")) > 0);

CREATE UNIQUE INDEX "InventoryMovement_one_capture_per_item"
  ON "InventoryMovement" ("orderItemId") WHERE "reason" = 'PAYMENT_CAPTURE';
CREATE UNIQUE INDEX "InventoryMovement_one_restore_per_item"
  ON "InventoryMovement" ("orderItemId") WHERE "reason" IN ('ORDER_CANCELLATION', 'RETURN_RESTOCK');

ALTER TABLE "IdempotencyRecord"
  ADD CONSTRAINT "IdempotencyRecord_identity_hash" CHECK (
    length(btrim("scope")) > 0 AND length(btrim("key")) > 0 AND "requestHash" ~ '^[0-9a-f]{64}$'
  ),
  ADD CONSTRAINT "IdempotencyRecord_lease_expiry" CHECK (
    "lockedUntil" > "processingStartedAt" AND "expiresAt" > "createdAt"
  ),
  ADD CONSTRAINT "IdempotencyRecord_result_state" CHECK (
    ("status" = 'PROCESSING' AND "completedAt" IS NULL AND "responseStatus" IS NULL AND "responseBody" IS NULL)
    OR ("status" IN ('SUCCEEDED', 'FAILED') AND "completedAt" IS NOT NULL
      AND "responseStatus" IS NOT NULL AND "responseStatus" BETWEEN 100 AND 599)
  );

CREATE FUNCTION commerce_reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = TG_TABLE_NAME || ' is append-only';
END;
$$;
CREATE TRIGGER "OrderStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "OrderStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
CREATE TRIGGER "PaymentAllocationStatusHistory_append_only" BEFORE UPDATE OR DELETE ON "PaymentAllocationStatusHistory"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();
CREATE TRIGGER "InventoryMovement_append_only" BEFORE UPDATE OR DELETE ON "InventoryMovement"
  FOR EACH ROW EXECUTE FUNCTION commerce_reject_audit_mutation();

CREATE FUNCTION commerce_check_inventory_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  purchased "OrderItem"%ROWTYPE;
BEGIN
  IF NEW."productId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "Product" p
    WHERE p."id" = NEW."productId" AND p."storeId" = NEW."storeId" AND NOT p."hasVariants"
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement product target must be a simple product in its store';
  END IF;
  IF NEW."orderItemId" IS NOT NULL THEN
    SELECT * INTO purchased FROM "OrderItem" WHERE "id" = NEW."orderItemId";
    IF NOT FOUND OR purchased."storeId" <> NEW."storeId"
      OR (NEW."productId" IS NOT NULL AND
        (purchased."productId" <> NEW."productId" OR purchased."variantId" IS NOT NULL))
      OR (NEW."variantId" IS NOT NULL AND purchased."variantId" IS DISTINCT FROM NEW."variantId") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement target must match its OrderItem and store';
    END IF;
    IF NEW."reason" IN ('PAYMENT_CAPTURE', 'ORDER_CANCELLATION', 'RETURN_RESTOCK')
      AND abs(NEW."quantityDelta"::bigint) <> purchased."quantity"::bigint THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'InventoryMovement must cover the entire purchased quantity';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "InventoryMovement_target_consistency" BEFORE INSERT ON "InventoryMovement"
  FOR EACH ROW EXECUTE FUNCTION commerce_check_inventory_target();

CREATE FUNCTION commerce_preserve_movement_order_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."storeId", NEW."productId", NEW."variantId", NEW."quantity")
    IS DISTINCT FROM ROW(OLD."storeId", OLD."productId", OLD."variantId", OLD."quantity")
    AND EXISTS (SELECT 1 FROM "InventoryMovement" WHERE "orderItemId" = OLD."id") THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'An OrderItem with inventory history cannot change its target or quantity';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OrderItem_preserve_inventory_history" BEFORE UPDATE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_movement_order_item();

-- Preserve the paid attempt even if it subsequently becomes fully refunded.
CREATE FUNCTION commerce_preserve_paid_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'Payment' AND OLD."paidAt" IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A successful payment cannot be deleted';
    END IF;
    IF ROW(NEW."id", NEW."checkoutOrderId", NEW."totalAmountMinor", NEW."currency", NEW."paidAt")
      IS DISTINCT FROM ROW(OLD."id", OLD."checkoutOrderId", OLD."totalAmountMinor", OLD."currency", OLD."paidAt") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Successful payment identity and amount are immutable';
    END IF;
  ELSIF TG_TABLE_NAME = 'CheckoutOrder' AND OLD."paidAt" IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout cannot be deleted';
    END IF;
    IF ROW(NEW."id", NEW."buyerId", NEW."totalAmountMinor", NEW."currency", NEW."paidAt", NEW."successfulPaymentId")
      IS DISTINCT FROM ROW(OLD."id", OLD."buyerId", OLD."totalAmountMinor", OLD."currency", OLD."paidAt", OLD."successfulPaymentId") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Paid checkout identity and successful payment are immutable';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Payment_preserve_paid_identity" BEFORE UPDATE OR DELETE ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_identity();
CREATE TRIGGER "CheckoutOrder_preserve_paid_identity" BEFORE UPDATE OR DELETE ON "CheckoutOrder"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_identity();

-- Validate final current rows, not NEW images queued before later updates in the transaction.
CREATE FUNCTION commerce_validate_checkout(target_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  checkout "CheckoutOrder"%ROWTYPE;
  successful "Payment"%ROWTYPE;
  allocation_count bigint;
  refunded_count bigint;
BEGIN
  SELECT * INTO checkout FROM "CheckoutOrder" WHERE "id" = target_id;
  IF NOT FOUND THEN RETURN; END IF;

  IF checkout."totalAmountMinor"::numeric <> (
    SELECT COALESCE(sum(o."itemsSubtotalMinor"::numeric), 0) FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Checkout total must equal the sum of StoreOrder subtotals';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id
    AND o."itemsSubtotalMinor"::numeric <> (
      SELECT COALESCE(sum(i."lineTotalMinor"::numeric), 0) FROM "OrderItem" i WHERE i."storeOrderId" = o."id"
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'StoreOrder subtotal must equal its OrderItem totals';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."checkoutOrderId" = target_id
    AND (p."totalAmountMinor" <> checkout."totalAmountMinor" OR p."currency" <> checkout."currency")
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Payment amount and currency must match checkout';
  END IF;

  IF checkout."successfulPaymentId" IS NOT NULL THEN
    SELECT * INTO successful FROM "Payment" WHERE "id" = checkout."successfulPaymentId";
    IF NOT FOUND OR successful."checkoutOrderId" <> target_id OR successful."paidAt" IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Checkout successfulPaymentId must reference its own paid attempt';
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."checkoutOrderId" = target_id AND p."paidAt" IS NOT NULL
    AND (checkout."status" <> 'PAID' OR checkout."successfulPaymentId" IS DISTINCT FROM p."id")
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Every paid attempt must be the successful payment of its checkout';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "PaymentAllocation" a
    JOIN "StoreOrder" o ON o."id" = a."storeOrderId"
    WHERE a."checkoutOrderId" = target_id AND (
      a."paymentId" IS DISTINCT FROM checkout."successfulPaymentId"
      OR a."storeId" <> o."storeId" OR a."grossAmountMinor" <> o."itemsSubtotalMinor"
      OR a."commissionRateBps" <> o."commissionRateBps" OR a."platformFeeMinor" <> o."platformFeeMinor"
      OR a."sellerAmountMinor" <> o."sellerAmountMinor" OR a."currency" <> o."currency"
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PaymentAllocation must match its order snapshot and successful payment';
  END IF;

  IF checkout."successfulPaymentId" IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM "StoreOrder" o WHERE o."checkoutOrderId" = target_id)
      OR EXISTS (
        SELECT 1 FROM "StoreOrder" o LEFT JOIN "PaymentAllocation" a ON a."storeOrderId" = o."id"
        WHERE o."checkoutOrderId" = target_id AND a."id" IS NULL
      ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout requires an allocation for every StoreOrder';
    END IF;
    SELECT count(*), count(*) FILTER (WHERE "status" = 'REFUNDED') INTO allocation_count, refunded_count
      FROM "PaymentAllocation" WHERE "paymentId" = successful."id";
    IF (refunded_count = 0 AND successful."status" <> 'PAID')
      OR (refunded_count = allocation_count AND successful."status" <> 'REFUNDED')
      OR (refunded_count > 0 AND refunded_count < allocation_count AND successful."status" <> 'PARTIALLY_REFUNDED') THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Parent payment status must reflect the refunded allocations';
    END IF;
  END IF;
END;
$$;

CREATE FUNCTION commerce_deferred_financial_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_checkout uuid;
  new_checkout uuid;
BEGIN
  IF TG_TABLE_NAME = 'CheckoutOrder' THEN
    IF TG_OP <> 'INSERT' THEN old_checkout := OLD."id"; END IF;
    IF TG_OP <> 'DELETE' THEN new_checkout := NEW."id"; END IF;
  ELSIF TG_TABLE_NAME = 'OrderItem' THEN
    IF TG_OP <> 'INSERT' THEN
      SELECT "checkoutOrderId" INTO old_checkout FROM "StoreOrder" WHERE "id" = OLD."storeOrderId";
    END IF;
    IF TG_OP <> 'DELETE' THEN
      SELECT "checkoutOrderId" INTO new_checkout FROM "StoreOrder" WHERE "id" = NEW."storeOrderId";
    END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN old_checkout := OLD."checkoutOrderId"; END IF;
    IF TG_OP <> 'DELETE' THEN new_checkout := NEW."checkoutOrderId"; END IF;
  END IF;
  IF old_checkout IS NOT NULL THEN PERFORM commerce_validate_checkout(old_checkout); END IF;
  IF new_checkout IS NOT NULL AND new_checkout IS DISTINCT FROM old_checkout THEN
    PERFORM commerce_validate_checkout(new_checkout);
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "CheckoutOrder_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "CheckoutOrder"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "StoreOrder_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "StoreOrder"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "OrderItem_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "OrderItem"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "Payment_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "Payment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();
CREATE CONSTRAINT TRIGGER "PaymentAllocation_financial_consistency" AFTER INSERT OR UPDATE OR DELETE ON "PaymentAllocation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce_deferred_financial_guard();

CREATE FUNCTION commerce_preserve_paid_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_checkout uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF TG_TABLE_NAME = 'OrderItem' THEN
      SELECT "checkoutOrderId" INTO target_checkout FROM "StoreOrder" WHERE "id" = NEW."storeOrderId";
    ELSE
      target_checkout := NEW."checkoutOrderId";
    END IF;
    IF EXISTS (SELECT 1 FROM "CheckoutOrder" WHERE "id" = target_checkout AND "paidAt" IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid checkout cannot receive new order snapshots';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'OrderItem' THEN
    SELECT "checkoutOrderId" INTO target_checkout FROM "StoreOrder" WHERE "id" = OLD."storeOrderId";
  ELSE
    target_checkout := OLD."checkoutOrderId";
  END IF;
  IF EXISTS (SELECT 1 FROM "CheckoutOrder" WHERE "id" = target_checkout AND "paidAt" IS NOT NULL) THEN
    IF TG_TABLE_NAME <> 'StoreOrder' OR TG_OP = 'DELETE' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A paid order snapshot cannot be changed or deleted';
    END IF;
    IF ROW(NEW."id", NEW."checkoutOrderId", NEW."storeId", NEW."buyerId", NEW."currency", NEW."itemsSubtotalMinor",
           NEW."commissionRateBps", NEW."platformFeeMinor", NEW."sellerAmountMinor", NEW."publicNumber", NEW."sequenceNumber")
      IS DISTINCT FROM ROW(OLD."id", OLD."checkoutOrderId", OLD."storeId", OLD."buyerId", OLD."currency", OLD."itemsSubtotalMinor",
           OLD."commissionRateBps", OLD."platformFeeMinor", OLD."sellerAmountMinor", OLD."publicNumber", OLD."sequenceNumber") THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'StoreOrder paid financial snapshot is immutable';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OrderItem_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();
CREATE TRIGGER "CheckoutDeliverySnapshot_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "CheckoutDeliverySnapshot"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();
CREATE TRIGGER "StoreOrder_paid_snapshot_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "StoreOrder"
  FOR EACH ROW EXECUTE FUNCTION commerce_preserve_paid_snapshot();


-- Engagement/operations constraints. Apply after the Prisma-generated baseline.
-- Constraints are transactional; immutable row triggers deliberately have no runtime bypass.
ALTER TABLE "ProductReview" ADD CONSTRAINT "ProductReview_rating_check"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "StoreReview" ADD CONSTRAINT "StoreReview_ratings_check"
  CHECK ("overallRating" BETWEEN 1 AND 5
     AND "communicationRating" BETWEEN 1 AND 5
     AND "processingSpeedRating" BETWEEN 1 AND 5
     AND "serviceRating" BETWEEN 1 AND 5);
ALTER TABLE "ReviewReply" ADD CONSTRAINT "ReviewReply_one_target_check"
  CHECK (num_nonnulls("productReviewId", "storeReviewId") = 1);

ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_target_check"
  CHECK (num_nonnulls("productId", "storeId", "productReviewId",
                     "storeReviewId", "reviewReplyId", "messageId") = 1
    AND CASE "targetType"
      WHEN 'PRODUCT' THEN "productId" IS NOT NULL
      WHEN 'STORE' THEN "storeId" IS NOT NULL
      WHEN 'PRODUCT_REVIEW' THEN "productReviewId" IS NOT NULL
      WHEN 'STORE_REVIEW' THEN "storeReviewId" IS NOT NULL
      WHEN 'REVIEW_REPLY' THEN "reviewReplyId" IS NOT NULL
      WHEN 'MESSAGE' THEN "messageId" IS NOT NULL
      ELSE false END);
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_resolution_check"
  CHECK (CASE
    WHEN "status" IN ('OPEN', 'UNDER_REVIEW') THEN
      "resolutionAction" IS NULL AND "resolvedAt" IS NULL
    WHEN "status" = 'REJECTED' THEN
      "resolutionAction" IS NOT NULL AND "resolutionAction" = 'NO_ACTION'
      AND "resolvedAt" IS NOT NULL
    WHEN "status" = 'RESOLVED' THEN
      "resolutionAction" IS NOT NULL AND "resolvedAt" IS NOT NULL
    ELSE false END);

CREATE UNIQUE INDEX "ModerationReport_active_product_key"
  ON "ModerationReport" ("reporterUserId", "productId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "productId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_store_key"
  ON "ModerationReport" ("reporterUserId", "storeId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "storeId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_product_review_key"
  ON "ModerationReport" ("reporterUserId", "productReviewId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "productReviewId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_store_review_key"
  ON "ModerationReport" ("reporterUserId", "storeReviewId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "storeReviewId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_reply_key"
  ON "ModerationReport" ("reporterUserId", "reviewReplyId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "reviewReplyId" IS NOT NULL;
CREATE UNIQUE INDEX "ModerationReport_active_message_key"
  ON "ModerationReport" ("reporterUserId", "messageId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW') AND "messageId" IS NOT NULL;

ALTER TABLE "ConversationReadState" ADD CONSTRAINT "ConversationReadState_cursor_pair_check"
  CHECK (num_nonnulls("lastReadMessageId", "lastReadAt") IN (0, 2));
ALTER TABLE "Message" ADD CONSTRAINT "Message_sender_type_check"
  CHECK (("senderType" = 'SYSTEM' AND "type" = 'SYSTEM_EVENT'
      AND "senderUserId" IS NULL AND "systemEventType" IS NOT NULL
      AND "deduplicationKey" IS NOT NULL)
    OR ("senderType" IN ('BUYER', 'STORE') AND "type" = 'USER_CONTENT'
      AND "senderUserId" IS NOT NULL AND "systemEventType" IS NULL));
ALTER TABLE "Message" ADD CONSTRAINT "Message_metadata_object_check"
  CHECK ("metadata" IS NULL OR jsonb_typeof("metadata") = 'object');
ALTER TABLE "MessageAttachment" ADD CONSTRAINT "MessageAttachment_image_check"
  CHECK ("type" = 'IMAGE' AND "mimeType" IN ('image/jpeg', 'image/png', 'image/webp')
    AND "sizeBytes" > 0 AND "position" BETWEEN 0 AND 4);

ALTER TABLE "Notification" ADD CONSTRAINT "Notification_entity_pair_check"
  CHECK (num_nonnulls("entityType", "entityId") IN (0, 2));
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_metadata_object_check"
  CHECK (jsonb_typeof("metadata") = 'object');
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_deduplication_key_check"
  CHECK (length(btrim("deduplicationKey")) > 0);
ALTER TABLE "ComparisonItem" ADD CONSTRAINT "ComparisonItem_position_check"
  CHECK ("position" BETWEEN 0 AND 3);

ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_shape_check"
  CHECK (CASE "eventType"
    WHEN 'STORE_VIEW' THEN "source" = 'PUBLIC_VIEW' AND "productId" IS NULL AND "variantId" IS NULL
    WHEN 'PRODUCT_VIEW' THEN "source" = 'PUBLIC_VIEW' AND "productId" IS NOT NULL
    WHEN 'ADD_TO_CART' THEN "source" = 'BACKEND_CART' AND "productId" IS NOT NULL
    WHEN 'CHECKOUT_STARTED' THEN "source" = 'BACKEND_CHECKOUT' AND "productId" IS NULL AND "variantId" IS NULL
    ELSE false END);
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_deduplication_check"
  CHECK ("deduplicationKey" IS NOT NULL AND length(btrim("deduplicationKey")) > 0);
ALTER TABLE "AnalyticsEvent" ADD CONSTRAINT "AnalyticsEvent_metadata_check"
  CHECK (jsonb_typeof("metadata") = 'object' AND CASE "eventType"
    WHEN 'STORE_VIEW' THEN "metadata" - ARRAY['pagePath', 'referrerPath'] = '{}'::jsonb
    WHEN 'PRODUCT_VIEW' THEN "metadata" - ARRAY['pagePath', 'referrerPath'] = '{}'::jsonb
    WHEN 'ADD_TO_CART' THEN "metadata" - ARRAY['operationId', 'cartItemId', 'quantity'] = '{}'::jsonb
    WHEN 'CHECKOUT_STARTED' THEN "metadata" - ARRAY['operationId', 'checkoutOrderId'] = '{}'::jsonb
    ELSE false END
    AND (NOT ("metadata" ? 'pagePath') OR jsonb_typeof("metadata"->'pagePath') = 'string')
    AND (NOT ("metadata" ? 'referrerPath') OR jsonb_typeof("metadata"->'referrerPath') = 'string')
    AND (NOT ("metadata" ? 'operationId') OR jsonb_typeof("metadata"->'operationId') = 'string')
    AND (NOT ("metadata" ? 'cartItemId') OR jsonb_typeof("metadata"->'cartItemId') = 'string')
    AND (NOT ("metadata" ? 'checkoutOrderId') OR jsonb_typeof("metadata"->'checkoutOrderId') = 'string')
    AND (NOT ("metadata" ? 'quantity') OR jsonb_typeof("metadata"->'quantity') = 'number'));

ALTER TABLE "AdminAuditLog" ADD CONSTRAINT "AdminAuditLog_metadata_object_check"
  CHECK (jsonb_typeof("metadata") = 'object');
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_version_check"
  CHECK ("version" > 0);
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_attempt_check"
  CHECK ("attemptCount" >= 0);
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_payload_object_check"
  CHECK (jsonb_typeof("payload") = 'object');
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_state_check"
  CHECK (CASE "status"
    WHEN 'PROCESSING' THEN "lockedAt" IS NOT NULL AND "lockToken" IS NOT NULL AND "deliveredAt" IS NULL
    WHEN 'DELIVERED' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NOT NULL
    WHEN 'PENDING' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NULL
    WHEN 'FAILED' THEN "lockedAt" IS NULL AND "lockToken" IS NULL AND "deliveredAt" IS NULL
    ELSE false END);

CREATE FUNCTION reject_engagement_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only; % is forbidden', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER "Message_immutable" BEFORE UPDATE OR DELETE ON "Message"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "MessageAttachment_immutable" BEFORE UPDATE OR DELETE ON "MessageAttachment"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "AnalyticsEvent_immutable" BEFORE UPDATE OR DELETE ON "AnalyticsEvent"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "AdminAuditLog_immutable" BEFORE UPDATE OR DELETE ON "AdminAuditLog"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();

CREATE TRIGGER "ProductReview_no_delete" BEFORE DELETE ON "ProductReview"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "StoreReview_no_delete" BEFORE DELETE ON "StoreReview"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "ReviewReply_no_delete" BEFORE DELETE ON "ReviewReply"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "ModerationReport_no_delete" BEFORE DELETE ON "ModerationReport"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "Conversation_no_delete" BEFORE DELETE ON "Conversation"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();
CREATE TRIGGER "Notification_no_delete" BEFORE DELETE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION reject_engagement_history_mutation();

CREATE FUNCTION preserve_notification_payload() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'readAt') IS DISTINCT FROM (to_jsonb(OLD) - 'readAt') THEN
    RAISE EXCEPTION 'Only Notification.readAt may change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Notification_payload_immutable" BEFORE UPDATE ON "Notification"
  FOR EACH ROW EXECUTE FUNCTION preserve_notification_payload();
