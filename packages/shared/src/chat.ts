export type ChatScope = "BUYER" | "STORE";
export type ChatAdminContext = { reportId: string; disputeId?: never } | { disputeId: string; reportId?: never };
export type ChatStartInput = { storeId: string; storeOrderId?: string } | { storeOrderId: string; storeId?: never };
export type ChatSendInput = { text: string | null; productId: string | null; storeOrderId: string | null; uploadIds: string[] };
export type ChatReadInput = { lastReadMessageId: string };
export type ChatAttachment = { id: string; uploadId: string; previewPath: string; contentType: "image/webp"; byteSize: number; width: number; height: number; position: number };
export type ChatUpload = Omit<ChatAttachment, "id" | "position">;
export type ChatProductContext = { id: string; available: boolean; name: string | null; priceMinor: string | null; imageUrl: string | null; href: string | null };
export type ChatOrderContext = { id: string; publicNumber: string; status: string; totalMinor: string; currency: string; href: string };
export type ChatSystemEvent = "ORDER_CREATED" | "ORDER_CONFIRMED" | "ORDER_SHIPPED" | "DISPUTE_OPENED" | "DISPUTE_RESOLVED" | "RETURN_APPROVED" | "RETURN_SHIPPED" | "RETURN_RECEIVED";
export type ChatMessage = {
  id: string; conversationId: string; senderType: ChatScope | "SYSTEM"; senderName: string;
  type: "USER_CONTENT" | "SYSTEM_EVENT"; text: string | null; systemEventType: ChatSystemEvent | null;
  createdAt: string; cursor: string; attachments: ChatAttachment[];
  product: ChatProductContext | null; storeOrder: ChatOrderContext | null; canReport: boolean;
};
export type ChatConversation = {
  id: string; scope: ChatScope | "ADMIN"; store: { id: string; name: string; href: string | null };
  buyer: { id: string; name: string }; createdAt: string; lastMessageAt: string | null;
  lastMessage: { id: string; text: string | null; senderType: ChatScope | "SYSTEM"; hasImages: boolean } | null;
  unreadCount: number; canSend: boolean; requiresOrderContext: boolean; sendUnavailableReason: string | null; imageMaxBytes: number;
  ownLastReadMessageId: string | null; peerLastReadMessageId: string | null; peerLastReadCreatedAt: string | null;
};
export type ChatConversationList = { items: ChatConversation[]; page: number; pageSize: number; total: number; asOf: string };
export type ChatMessagePage = { items: ChatMessage[]; nextBefore: string | null; nextAfter: string | null; latestCursor: string | null; asOf: string };
export type ChatUnread = { buyer: number; store: number; total: number };
export type ChatReadReceipt = { lastReadMessageId: string; lastReadAt: string; unreadCount: number };
export type ChatStartReceipt = ChatConversation;
export type ChatSendReceipt = ChatMessage;
