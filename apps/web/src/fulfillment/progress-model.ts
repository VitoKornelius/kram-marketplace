import type { BuyerStoreOrderDTO, SellerStoreOrderDTO, StoreOrderStatus } from "@marketplace/shared";
type Order = BuyerStoreOrderDTO | SellerStoreOrderDTO;
export function orderMilestones(order: Order) {
  const stages: { status: StoreOrderStatus; label: string; at: string | null }[] = [
    { status: "PENDING_PAYMENT", label: "Оформлено", at: order.createdAt },
    { status: "PAID", label: "Оплачено", at: "paidAt" in order ? order.paidAt : null },
    { status: "CONFIRMED", label: "Підтверджено", at: order.confirmedAt },
    { status: "PROCESSING", label: "Готується", at: order.processingAt },
    { status: "SHIPPED", label: "Відправлено", at: order.shippedAt || order.shipment?.shippedAt || null },
    { status: "COMPLETED", label: order.completionAuthority === "BUYER" ? "Отримано" : "Завершено", at: order.completedAt },
  ];
  return stages.map(stage => {
    const at = stage.at || order.history.find(event => event.toStatus === stage.status)?.createdAt || null;
    return { ...stage, at, recorded: !!at || order.status === stage.status, current: order.status === stage.status };
  });
}
export function orderGuidance(order: Order, audience: "BUYER" | "SELLER"): { title: string; description: string; action?: string; href?: string } {
  const seller = audience === "SELLER"; const prefix = seller ? "/seller" : "";
  if (order.status === "CANCELLED" || order.status === "EXPIRED") return { title: order.status === "EXPIRED" ? "Оформіть нове замовлення за потреби" : "Замовлення вже скасовано", description: "Виконання цього замовлення припинено. Перегляньте збережену історію та стан суми в обліку.", action: "Переглянути історію", href: "#order-history" };
  if (order.status === "REFUNDED") return { title: "Повернення суми завершено", description: "Суму повернено у внутрішньому обліку. Це не банківський переказ. Подробиці збережені в історії замовлення.", action: "Переглянути історію", href: "#order-history" };
  if (order.status === "DISPUTED" || order.dispute && ["OPEN", "UNDER_REVIEW"].includes(order.dispute.status)) return { title: "Потрібно вирішити спір", description: "Перегляньте звернення та докази. Рішення й подальші дії будуть на сторінці спору.", action: "Переглянути спір", href: order.dispute ? `${prefix}/disputes/${order.dispute.id}` : "#order-resolution" };
  if (order.returnRequest && ["REQUESTED", "APPROVED", "RETURN_SHIPPED", "RETURN_RECEIVED"].includes(order.returnRequest.status)) return { title: "Триває повернення товарів", description: "Подальший крок залежить від стану повернення. Відкрийте його, щоб перевірити погодження та дані зворотної доставки.", action: "Переглянути повернення", href: `${prefix}/returns/${order.returnRequest.id}` };
  if (order.status === "COMPLETED") return { title: "Замовлення завершено", description: order.completionAuthority === "BUYER" ? seller ? "Покупець підтвердив отримання товарів. Інформація про замовлення залишається в історії." : "Ви підтвердили отримання. Нижче можна перевірити можливість залишити відгук про покупку." : order.completionAuthority === "ADMIN" ? "Замовлення завершено рішенням адміністратора. Це не підтвердження отримання покупцем." : "Завершення зафіксовано. Хто саме підтвердив його, у збережених даних не зазначено.", action: "Переглянути історію", href: "#order-history" };
  if (!seller) {
    if (order.status === "PENDING_PAYMENT" && "checkoutId" in order) return { title: "Завершіть оплату", description: "Перейдіть до оформлення, щоб перевірити суму та доступність оплати. Неоплачене оформлення об’єднує замовлення всіх вибраних магазинів.", action: "До оформлення та оплати", href: `/checkout/${order.checkoutId}` };
    if (order.status === "SHIPPED") return "canConfirmReceipt" in order && order.canConfirmReceipt ? { title: "Очікуйте доставку й перевірте товари", description: "Дані відправлення вже доступні. Підтверджуйте отримання лише після того, як отримали та перевірили всі товари.", action: "До підтвердження отримання", href: "#order-receipt" } : { title: "Перевірте стан замовлення", description: "Зараз підтвердження отримання недоступне. Перегляньте причину та доступні дії нижче.", action: "Переглянути стан отримання", href: "#order-receipt" };
    return { title: order.status === "PAID" ? "Очікуємо підтвердження магазину" : order.status === "CONFIRMED" ? "Магазин прийняв замовлення" : "Магазин готує ваші товари", description: "Наразі додаткових дій від вас не потрібно. Після відправлення тут з’являться перевізник і номер відстеження.", action: "Перевірити доставку", href: "#order-delivery" };
  }
  if (order.status === "SHIPPED") return { title: "Очікуємо отримання покупцем", description: "Відправлення збережено. Покупець має перевірити товари й підтвердити отримання. Замовлення не завершується автоматично з часом.", action: "Переглянути відправлення", href: "#order-delivery" };
  const expected = order.status === "PAID" ? "CONFIRM" : order.status === "CONFIRMED" ? "START_PROCESSING" : order.status === "PROCESSING" ? "SHIP" : null;
  if (expected && "availableActions" in order && order.availableActions.includes(expected)) return { title: expected === "CONFIRM" ? "Підтвердьте нове замовлення" : expected === "START_PROCESSING" ? "Почніть підготовку товарів" : "Підготуйте дані відправлення", description: expected === "SHIP" ? "Перевірте товари, перевізника й номер відстеження. Підтверджуйте відправлення лише після фактичної передачі посилки." : "Перевірте склад замовлення та дані доставки. Кнопка наступної дії розміщена одразу під етапами.", action: "До наступної дії", href: "#order-actions" };
  return { title: "Перевірте доступні дії", description: "Поточний стан не дозволяє перейти до наступного етапу виконання. Оновіть дані й перегляньте пояснення нижче.", action: "Переглянути деталі", href: "#order-resolution" };
}
