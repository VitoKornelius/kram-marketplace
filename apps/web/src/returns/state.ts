import type { AdminReceiveReturnInput, DenyReturnReceiptInput, DisputeDetailDTO, ReturnAction, ReturnDetailDTO, ReturnEventDTO, ReturnReceiptFinding, ReturnStatus } from "@marketplace/shared";

export const returnStatuses: Record<ReturnStatus, string> = { REQUESTED: "Запит подано", APPROVED: "Повернення погоджено", REJECTED: "Відхилено", CANCELLED: "Скасовано", RETURN_SHIPPED: "Відправлено магазину", RETURN_RECEIVED: "Отримано магазином", REFUNDED: "Суму повернено" };
export const returnActionNames: Record<ReturnAction, string> = { REQUEST: "Подано запит", APPROVE: "Погоджено повернення", REJECT: "Магазин відхилив запит", CANCEL: "Покупець скасував запит", SHIP: "Відправлено повернення", DISPUTE_LINKED: "Повернення передано до спору", ADMIN_RETURN_REQUIRED: "Адміністратор визначив обов’язкове повернення", ADMIN_RETURN_DENIED: "Адміністратор не підтвердив отримання повернення", RECEIVE: "Отримано повернення", REFUND: "Повернено повну суму" };
export const receiptFindings: Record<ReturnReceiptFinding, string> = { NOT_RECEIVED: "Повернення не отримано", RECEIPT_NOT_PROVEN: "Отримання повернення не доведено", INVALID_TRACKING: "Некоректні дані відстеження" };
export const restockNames = { PENDING: "Рішення щодо складу ще не прийнято", RESTOCK: "Усі товари повернено до складського залишку", DO_NOT_RESTOCK: "Без відновлення складського залишку" };
export const orderedReturnEvents = (history: ReturnEventDTO[]) => [...history].sort((left, right) => left.version - right.version);
export const explicitRestock = (choice: string, available: ReturnDetailDTO["availableRestockDecisions"]) => (choice === "RESTOCK" || choice === "DO_NOT_RESTOCK") && available.includes(choice);
export function returnOutcomeText(detail: Pick<ReturnDetailDTO, "status" | "receiptAdjudication" | "mode">) {
  if (detail.receiptAdjudication) return "Отримання повернення не підтверджено за рішенням адміністратора; кошти в обліку передано магазину.";
  if (detail.status === "REFUNDED") return "Повернення отримано. Повну суму товарів повернено покупцю в внутрішньому обліку.";
  if (detail.mode === "DISPUTE_REQUIRED") return "Рішення на користь покупця потребує отримання повернення. кошти в обліку залишаються в спорі.";
  if (detail.mode === "DISPUTE_PENDING") return "Повернення перебуває на розгляді у спорі. Подальше відправлення та приймання очікують рішення адміністратора.";
  return null;
}
/** Both versions refer to the evidence actually reviewed in this dialog. */
export function reviewedAdminBody(detail: ReturnDetailDTO, dispute: DisputeDetailDTO, input: { reason: string; evidenceIds: string[]; reviewed: boolean; finding?: ReturnReceiptFinding }): AdminReceiveReturnInput | DenyReturnReceiptInput | null {
  const evidenceIds = [...new Set(input.evidenceIds)]; const reason = input.reason.trim();
  if (!input.reviewed || !reason || reason.length > 2000 || !detail.dispute || detail.dispute.id !== dispute.id || detail.dispute.version !== dispute.version || evidenceIds.length > 100 || evidenceIds.some(id => !dispute.evidence.some(item => item.id === id))) return null;
  const base = { expectedVersion: detail.version, expectedDisputeVersion: dispute.version, reason, evidenceIds, evidenceReviewed: true as const };
  if (input.finding) return detail.availableActions.includes("DENY_RECEIPT_AND_RELEASE") ? { ...base, finding: input.finding } : null;
  return evidenceIds.length && detail.availableActions.includes("RECEIVE_AND_REFUND") && detail.availableRestockDecisions.includes("DO_NOT_RESTOCK") ? { ...base, restockDecision: "DO_NOT_RESTOCK" } : null;
}
