import { MarketplaceHome } from "./marketplace-home";
import { SellerWorkspace } from "./seller-workspace";
import { NotificationSession } from "./notifications/hooks";
import { ChatSession } from "./chat/hooks";
import { ReviewSession } from "./reviews/hooks";
import { ReportActorSession } from "./reports/hooks";
import { ReportFeedback } from "./reports/common";
import { AdminSession } from "./admin/hooks";
import { PlatformInfoProvider, usePlatformInfo } from "./platform-info";
import { FavoritesSession } from "./favorites/hooks";
import { ComparisonSession } from "./comparison/hooks";
import React, { lazy, Suspense, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { initializeAuth, restoreSession, useAuth } from "./auth";
import { Loading, Notice } from "./components";
import { CartSession } from "./cart/hooks";
import { CheckoutSession } from "./checkout/hooks";
import { FulfillmentSession } from "./fulfillment/hooks";
import { ResolutionSession } from "./resolution/hooks";
import { RouteBoundary } from "./route-boundary";
import { SiteHeader } from "./site-header";
import "./styles.css";
import "./resolution/resolution.css";
import "./navigation.css";

const NotificationCenterPage = lazy(() => import("./notifications/pages").then(module => ({ default: module.NotificationCenterPage })));
const NotificationPreferencesPage = lazy(() => import("./notifications/pages").then(module => ({ default: module.NotificationPreferencesPage })));
const SellerDashboardPage = lazy(() => import("./seller-analytics").then(module => ({ default: module.SellerDashboardPage })));
const SellerAnalyticsPage = lazy(() => import("./seller-analytics").then(module => ({ default: module.SellerAnalyticsPage })));
const SellerFinancePage = lazy(() => import("./seller-analytics").then(module => ({ default: module.SellerFinancePage })));
const SellerFinanceTransactionsPage = lazy(() => import("./seller-analytics").then(module => ({ default: module.SellerFinanceTransactionsPage })));
const ChatPage = lazy(() => import("./chat/pages").then(module => ({ default: module.ChatPage })));
const AdminChatPage = lazy(() => import("./chat/pages").then(module => ({ default: module.AdminChatPage })));
const BuyerReviewsPage = lazy(() => import("./reviews/pages").then(module => ({ default: module.BuyerReviewsPage })));
const SellerReviewsPage = lazy(() => import("./reviews/pages").then(module => ({ default: module.SellerReviewsPage })));
const AdminReviewsPage = lazy(() => import("./reviews/pages").then(module => ({ default: module.AdminReviewsPage })));
const StoreReviewsPage = lazy(() => import("./reviews/public").then(module => ({ default: module.StoreReviewsPage })));
const MyReportsPage = lazy(() => import("./reports/pages").then(module => ({ default: module.MyReportsPage })));
const MyReportDetailPage = lazy(() => import("./reports/pages").then(module => ({ default: module.MyReportDetailPage })));
const AdminReportsPage = lazy(() => import("./reports/pages").then(module => ({ default: module.AdminReportsPage })));
const AdminReportDetailPage = lazy(() => import("./reports/pages").then(module => ({ default: module.AdminReportDetailPage })));
const AdminLayout = lazy(() => import("./admin/layout").then(module => ({ default: module.AdminLayout })));
const AdminDashboardPage = lazy(() => import("./admin/dashboard").then(module => ({ default: module.AdminDashboardPage })));
const AdminUsersPage = lazy(() => import("./admin/users").then(module => ({ default: module.AdminUsersPage })));
const AdminUserDetailPage = lazy(() => import("./admin/users").then(module => ({ default: module.AdminUserDetailPage })));
const AdminOrderIndexPage = lazy(() => import("./admin/orders").then(module => ({ default: module.AdminOrderIndexPage })));
const AdminFinancePage = lazy(() => import("./admin/finance").then(module => ({ default: module.AdminFinancePage })));
const AdminPaymentDetailPage = lazy(() => import("./admin/finance").then(module => ({ default: module.AdminPaymentDetailPage })));
const AdminSettingsPage = lazy(() => import("./admin/settings").then(module => ({ default: module.AdminSettingsPage })));
const AdminAuditPage = lazy(() => import("./admin/audit").then(module => ({ default: module.AdminAuditPage })));
const AdminAuditDetailPage = lazy(() => import("./admin/audit").then(module => ({ default: module.AdminAuditDetailPage })));
const FavoritesPage = lazy(() => import("./favorites/pages").then(module => ({ default: module.FavoritesPage })));
const ComparisonPage = lazy(() => import("./comparison/pages").then(module => ({ default: module.ComparisonPage })));
const ForgotPasswordPage = lazy(() => import("./auth-pages").then(module => ({ default: module.ForgotPasswordPage })));
const LoginPage = lazy(() => import("./auth-pages").then(module => ({ default: module.LoginPage })));
const ProfilePage = lazy(() => import("./auth-pages").then(module => ({ default: module.ProfilePage })));
const RegisterPage = lazy(() => import("./auth-pages").then(module => ({ default: module.RegisterPage })));
const ResetPasswordPage = lazy(() => import("./auth-pages").then(module => ({ default: module.ResetPasswordPage })));
const VerifyEmailPage = lazy(() => import("./auth-pages").then(module => ({ default: module.VerifyEmailPage })));
const AdminStoreDetailPage = lazy(() => import("./store-pages").then(module => ({ default: module.AdminStoreDetailPage })));
const AdminStoreGuard = lazy(() => import("./store-pages").then(module => ({ default: module.AdminStoreGuard })));
const AdminStoresPage = lazy(() => import("./store-pages").then(module => ({ default: module.AdminStoresPage })));
const SellerPage = lazy(() => import("./store-pages").then(module => ({ default: module.SellerPage })));
const AdminCategoriesPage = lazy(() => import("./category-pages").then(module => ({ default: module.AdminCategoriesPage })));
const AdminCategoryDetailPage = lazy(() => import("./category-pages").then(module => ({ default: module.AdminCategoryDetailPage })));
const NewProductPage = lazy(() => import("./products/pages").then(module => ({ default: module.NewProductPage })));
const ProductDetailPage = lazy(() => import("./products/pages").then(module => ({ default: module.ProductDetailPage })));
const ProductsPage = lazy(() => import("./products/pages").then(module => ({ default: module.ProductsPage })));
const PublicProductPage = lazy(() => import("./products/pages").then(module => ({ default: module.PublicProductPage })));
const CatalogPage = lazy(() => import("./catalog/pages").then(module => ({ default: module.CatalogPage })));
const PublicStorePage = lazy(() => import("./storefront/pages").then(module => ({ default: module.PublicStorePage })));
const StoreBuilderPage = lazy(() => import("./builder/pages").then(module => ({ default: module.StoreBuilderPage })));
const StorePreviewPage = lazy(() => import("./builder/pages").then(module => ({ default: module.StorePreviewPage })));
const CollectionsPage = lazy(() => import("./collections/pages").then(module => ({ default: module.CollectionsPage })));
const CollectionEditorPage = lazy(() => import("./collections/pages").then(module => ({ default: module.CollectionEditorPage })));
const CartPage = lazy(() => import("./cart").then(module => ({ default: module.CartPage })));
const CheckoutPage = lazy(() => import("./checkout").then(module => ({ default: module.CheckoutPage })));
const CheckoutPaymentPage = lazy(() => import("./checkout").then(module => ({ default: module.CheckoutPaymentPage })));
const OrderDetailPage = lazy(() => import("./checkout").then(module => ({ default: module.OrderDetailPage })));
const OrdersPage = lazy(() => import("./checkout").then(module => ({ default: module.OrdersPage })));
const AdminShippedAttentionPage = lazy(() => import("./fulfillment").then(module => ({ default: module.AdminShippedAttentionPage })));
const SellerOrderDetailPage = lazy(() => import("./fulfillment").then(module => ({ default: module.SellerOrderDetailPage })));
const SellerOrdersPage = lazy(() => import("./fulfillment").then(module => ({ default: module.SellerOrdersPage })));
const AdminOrderDetailPage = lazy(() => import("./resolution/pages").then(module => ({ default: module.AdminOrderDetailPage })));
const DisputeDetailPage = lazy(() => import("./resolution/pages").then(module => ({ default: module.DisputeDetailPage })));
const DisputesPage = lazy(() => import("./resolution/pages").then(module => ({ default: module.DisputesPage })));
const ReturnDetailPage = lazy(() => import("./returns/pages").then(module => ({ default: module.ReturnDetailPage })));
const ReturnListPage = lazy(() => import("./returns/pages").then(module => ({ default: module.ReturnListPage })));

const SellerStoreSettingsPage = lazy(() => import("./store-settings").then(module => ({ default: module.SellerStoreSettingsPage })));
const StoreDirectoryPage = lazy(() => import("./discovery/stores").then(module => ({ default: module.StoreDirectoryPage })));
const BuyerAccountPage = lazy(() => import("./discovery/account").then(module => ({ default: module.BuyerAccountPage })));

function ProtectedRoute({ children }: { children: ReactNode }) {
  const auth = useAuth(); const location = useLocation();
  if (auth.status === "loading") return <main className="state-page"><Loading /></main>;
  if (auth.status === "unavailable") return <main className="state-page"><h1>Не вдалося відкрити профіль</h1><Notice kind="error">{auth.message}</Notice><div className="session-actions"><button className="button button-primary" onClick={() => { void restoreSession(); }}>Спробувати ще раз</button><Link className="button button-secondary" to="/login">До входу</Link></div></main>;
  if (!auth.user) return <Navigate to={`/login?returnUrl=${encodeURIComponent(location.pathname + location.search + location.hash)}`} replace />;
  return children;
}

function EntryRoute({ children }: { children: ReactNode }) {
  const auth = useAuth();
  return auth.status === "loading" ? <main className="state-page"><Loading /></main> : children;
}

function RouteEffects() {
  const location = useLocation(); const { marketplaceName } = usePlatformInfo();
  useEffect(() => {
    const titles: Record<string, string> = { "/": "Маркетплейс", "/cart": "Кошик", "/favorites": "Обране", "/compare": "Порівняння", "/login": "Вхід", "/register": "Реєстрація", "/profile": "Мій профіль", "/account": "Мій кабінет", "/stores": "Магазини", "/notifications": "Центр сповіщень", "/account/notification-settings": "Налаштування сповіщень", "/admin/notifications": "Сповіщення адміністратора", "/account/reviews": "Мої відгуки", "/seller/reviews": "Відгуки магазину", "/admin": "Адмінпанель", "/admin/dashboard": "Огляд платформи", "/search": "Пошук", "/forgot-password": "Відновлення пароля" };
    const sections = [
      ["/seller/store/settings", "Налаштування магазину"], ["/seller/dashboard", "Огляд магазину"], ["/seller/analytics", "Аналітика магазину"],
      ["/seller/finance/transactions", "Фінансові операції магазину"], ["/seller/finance", "Фінанси магазину"],
      ["/account/reports", "Мої скарги"], ["/admin/reports", "Розгляд скарг"], ["/admin/reviews", "Модерація відгуків"],
      ["/admin/users", "Користувачі"], ["/admin/finance/payments", "Платіж"], ["/admin/finance", "Фінанси"],
      ["/admin/settings", "Налаштування платформи"], ["/admin/audit-log", "Журнал аудиту"],
      ["/admin/orders/shipped-attention", "Увага до відправлень"], ["/admin/orders", "Розгляд замовлень"],
      ["/admin/disputes", "Черга спорів"], ["/admin/returns", "Розгляд повернень"], ["/admin/products", "Модерація товарів"],
      ["/admin/categories", "Категорії каталогу"], ["/admin/stores", "Керування магазинами"],
      ["/seller/messages", "Повідомлення магазину"], ["/messages", "Повідомлення"], ["/seller/orders", "Замовлення магазину"], ["/seller/disputes", "Спори магазину"], ["/seller/returns", "Повернення магазину"], ["/seller/products", "Товари магазину"],
      ["/checkout", "Оформлення"], ["/orders", "Мої замовлення"], ["/disputes", "Мої спори"], ["/returns", "Мої повернення"],
      ["/catalog", "Каталог"], ["/products", "Товар"], ["/seller", "Ваш магазин"], ["/reset-password", "Новий пароль"], ["/verify-email", "Підтвердження email"],
    ] as const;
    const title = titles[location.pathname] ?? (location.pathname.startsWith("/store/") ? location.pathname.endsWith("/reviews") ? "Відгуки про магазин" : "Магазин" : sections.find(([path]) => location.pathname === path || location.pathname.startsWith(`${path}/`))?.[1] ?? "Сторінку не знайдено");
    document.title = `${title} — ${marketplaceName}`;
  }, [location.pathname, marketplaceName]);
  // A public branding refresh updates the title without moving the reader.
  useEffect(() => { window.scrollTo({ top: 0, behavior: "instant" }); }, [location.pathname]);
  return null;
}

function NotFoundPage() {
  return <main className="state-page"><span className="kicker">404</span><h1>Сторінку не знайдено</h1><p>Перевірте адресу або поверніться на головну.</p><Link className="button button-primary" to="/">На головну <ArrowRight size={18} aria-hidden="true" /></Link></main>;
}

function App() {
  const platform = usePlatformInfo(); const location = useLocation();
  useEffect(() => { void initializeAuth(); }, []);
  return <><CartSession /><FavoritesSession /><ComparisonSession /><ChatSession /><NotificationSession /><CheckoutSession /><FulfillmentSession /><ResolutionSession /><ReviewSession /><AdminSession /><RouteEffects /><a className="skip-link" href="#page-content">До вмісту</a>
    <SiteHeader />
    <ReportActorSession /><ReportFeedback />
    <div id="page-content" tabIndex={-1}>{platform.maintenanceMode && <section className="maintenance-notice" aria-label="Пауза нових покупок"><Notice kind="warning"><strong>Нові покупки тимчасово призупинено.</strong><p>Зміни кошика, оформлення та оплата стануть доступними після технічного обслуговування. Строк чинних неоплачених оформлень не подовжується. Каталог, вхід, повідомлення, оплачені замовлення, спори й повернення доступні.</p><button type="button" className="button button-secondary" onClick={() => { void platform.refresh(); }}>Перевірити доступність покупок</button></Notice></section>}<SellerWorkspace><RouteBoundary key={location.pathname}><Suspense fallback={<main className="state-page"><Loading>Завантажуємо сторінку…</Loading></main>}><Routes>
      <Route path="/" element={<MarketplaceHome />} />
      <Route path="/stores" element={<StoreDirectoryPage />} />
      <Route path="/catalog" element={<CatalogPage />} />
      <Route path="/catalog/*" element={<CatalogPage />} />
      <Route path="/search" element={<CatalogPage />} />
      <Route path="/store/:slug" element={<PublicStorePage />} />
      <Route path="/store/:slug/catalog" element={<PublicStorePage />} />
      <Route path="/store/:slug/collections/:collectionSlug" element={<PublicStorePage />} />
      <Route path="/store/:slug/about" element={<PublicStorePage />} />
      <Route path="/store/:slug/reviews" element={<StoreReviewsPage />} />
      <Route path="/login" element={<EntryRoute><LoginPage /></EntryRoute>} />
      <Route path="/register" element={<EntryRoute><RegisterPage /></EntryRoute>} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password/:token?" element={<ResetPasswordPage />} />
      <Route path="/verify-email/:token?" element={<VerifyEmailPage />} />
      <Route path="/profile" element={<ProtectedRoute><ProfilePage /></ProtectedRoute>} />
      <Route path="/account" element={<ProtectedRoute><BuyerAccountPage /></ProtectedRoute>} />
      <Route path="/notifications" element={<ProtectedRoute><NotificationCenterPage /></ProtectedRoute>} />
      <Route path="/account/notification-settings" element={<ProtectedRoute><NotificationPreferencesPage /></ProtectedRoute>} />
      <Route path="/cart" element={<ProtectedRoute><CartPage /></ProtectedRoute>} />
      <Route path="/favorites" element={<ProtectedRoute><FavoritesPage /></ProtectedRoute>} />
      <Route path="/messages" element={<ProtectedRoute><ChatPage scope="BUYER" /></ProtectedRoute>} />
      <Route path="/messages/:conversationId" element={<ProtectedRoute><ChatPage scope="BUYER" /></ProtectedRoute>} />
      <Route path="/seller/messages" element={<ProtectedRoute><ChatPage scope="STORE" /></ProtectedRoute>} />
      <Route path="/seller/messages/:conversationId" element={<ProtectedRoute><ChatPage scope="STORE" /></ProtectedRoute>} />
      <Route path="/admin/conversations/:conversationId" element={<ProtectedRoute><AdminChatPage /></ProtectedRoute>} />
      <Route path="/compare" element={<ProtectedRoute><ComparisonPage /></ProtectedRoute>} />
      <Route path="/checkout" element={<ProtectedRoute><CheckoutPage /></ProtectedRoute>} />
      <Route path="/checkout/:checkoutId" element={<ProtectedRoute><CheckoutPaymentPage /></ProtectedRoute>} />
      <Route path="/account/reviews" element={<ProtectedRoute><BuyerReviewsPage /></ProtectedRoute>} />
      <Route path="/account/reports" element={<ProtectedRoute><MyReportsPage /></ProtectedRoute>} />
      <Route path="/account/reports/:reportId" element={<ProtectedRoute><MyReportDetailPage /></ProtectedRoute>} />
      <Route path="/seller/reviews" element={<ProtectedRoute><SellerReviewsPage /></ProtectedRoute>} />
      <Route path="/orders" element={<ProtectedRoute><OrdersPage /></ProtectedRoute>} />
      <Route path="/orders/:orderId" element={<ProtectedRoute><OrderDetailPage /></ProtectedRoute>} />
      <Route path="/disputes" element={<ProtectedRoute><DisputesPage /></ProtectedRoute>} />
      <Route path="/disputes/:disputeId" element={<ProtectedRoute><DisputeDetailPage /></ProtectedRoute>} />
      <Route path="/returns" element={<ProtectedRoute><ReturnListPage /></ProtectedRoute>} />
      <Route path="/returns/:returnId" element={<ProtectedRoute><ReturnDetailPage /></ProtectedRoute>} />
      <Route path="/seller/orders" element={<ProtectedRoute><SellerOrdersPage /></ProtectedRoute>} />
      <Route path="/seller/orders/:orderId" element={<ProtectedRoute><SellerOrderDetailPage /></ProtectedRoute>} />
      <Route path="/seller/disputes" element={<ProtectedRoute><DisputesPage context="SELLER" /></ProtectedRoute>} />
      <Route path="/seller/disputes/:disputeId" element={<ProtectedRoute><DisputeDetailPage context="SELLER" /></ProtectedRoute>} />
      <Route path="/seller/returns" element={<ProtectedRoute><ReturnListPage context="SELLER" /></ProtectedRoute>} />
      <Route path="/seller/returns/:returnId" element={<ProtectedRoute><ReturnDetailPage context="SELLER" /></ProtectedRoute>} />
      <Route path="/seller/products" element={<ProtectedRoute><ProductsPage /></ProtectedRoute>} />
      <Route path="/seller/dashboard" element={<ProtectedRoute><SellerDashboardPage /></ProtectedRoute>} />
      <Route path="/seller/analytics" element={<ProtectedRoute><SellerAnalyticsPage /></ProtectedRoute>} />
      <Route path="/seller/finance" element={<ProtectedRoute><SellerFinancePage /></ProtectedRoute>} />
      <Route path="/seller/finance/transactions" element={<ProtectedRoute><SellerFinanceTransactionsPage /></ProtectedRoute>} />
      <Route path="/seller/products/new" element={<ProtectedRoute><NewProductPage /></ProtectedRoute>} />
      <Route path="/seller/products/:productId" element={<ProtectedRoute><ProductDetailPage /></ProtectedRoute>} />
      <Route path="/seller/collections" element={<ProtectedRoute><CollectionsPage /></ProtectedRoute>} />
      <Route path="/seller/collections/new" element={<ProtectedRoute><CollectionEditorPage /></ProtectedRoute>} />
      <Route path="/seller/collections/:id/edit" element={<ProtectedRoute><CollectionEditorPage /></ProtectedRoute>} />
      <Route path="/seller/store/settings" element={<ProtectedRoute><SellerStoreSettingsPage /></ProtectedRoute>} />
      <Route path="/seller/store/design" element={<ProtectedRoute><StoreBuilderPage /></ProtectedRoute>} />
      <Route path="/seller/store/preview" element={<ProtectedRoute><StorePreviewPage /></ProtectedRoute>} />
      <Route path="/products/:productId" element={<PublicProductPage />} />
      <Route path="/seller/*" element={<ProtectedRoute><SellerPage /></ProtectedRoute>} />
      <Route path="/admin" element={<ProtectedRoute><AdminStoreGuard><AdminLayout /></AdminStoreGuard></ProtectedRoute>}>
        <Route index element={<Navigate to="/admin/dashboard" replace />} />
        <Route path="dashboard" element={<AdminDashboardPage />} />
        <Route path="users" element={<AdminUsersPage />} />
        <Route path="users/:userId" element={<AdminUserDetailPage />} />
        <Route path="stores" element={<AdminStoresPage />} />
        <Route path="stores/:storeId" element={<AdminStoreDetailPage />} />
        <Route path="products" element={<ProductsPage admin />} />
        <Route path="products/:productId" element={<ProductDetailPage admin />} />
        <Route path="categories" element={<AdminCategoriesPage />} />
        <Route path="categories/:categoryId" element={<AdminCategoryDetailPage />} />
        <Route path="orders" element={<AdminOrderIndexPage />} />
        <Route path="orders/shipped-attention" element={<AdminShippedAttentionPage />} />
        <Route path="orders/:orderId" element={<AdminOrderDetailPage />} />
        <Route path="disputes" element={<DisputesPage context="ADMIN" />} />
        <Route path="disputes/:disputeId" element={<DisputeDetailPage context="ADMIN" />} />
        <Route path="returns" element={<ReturnListPage context="ADMIN" />} />
        <Route path="returns/:returnId" element={<ReturnDetailPage context="ADMIN" />} />
        <Route path="reviews" element={<AdminReviewsPage />} />
        <Route path="reports" element={<AdminReportsPage />} />
        <Route path="notifications" element={<NotificationCenterPage admin />} />
        <Route path="reports/:reportId" element={<AdminReportDetailPage />} />
        <Route path="finance" element={<AdminFinancePage />} />
        <Route path="finance/payments/:paymentId" element={<AdminPaymentDetailPage />} />
        <Route path="settings" element={<AdminSettingsPage />} />
        <Route path="audit-log" element={<AdminAuditPage />} />
        <Route path="audit-log/:auditId" element={<AdminAuditDetailPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
      <Route path="*" element={<NotFoundPage />} />
    </Routes></Suspense></RouteBoundary></SellerWorkspace></div>
    <footer className="site-footer"><span className="footer-brand">{platform.marketplaceName} · Marketplace V1</span><div className="footer-support">{platform.unavailable ? <><span role="status">Контакти підтримки тимчасово недоступні.</span><button type="button" className="inline-button" onClick={() => { void platform.refresh(); }}>Оновити інформацію</button></> : platform.supportEmail ? <a className="text-link" href={`mailto:${encodeURIComponent(platform.supportEmail)}`}>Підтримка: {platform.supportEmail}</a> : <span>Контакт підтримки ще не вказано.</span>}</div></footer>
  </>;
}

createRoot(document.getElementById("root")!).render(<React.StrictMode><BrowserRouter><PlatformInfoProvider><App /></PlatformInfoProvider></BrowserRouter></React.StrictMode>);

