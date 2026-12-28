import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { ChevronDown, Inbox, LayoutGrid, Store, UserRound } from "lucide-react";
import { useAuth } from "./auth";
import { usePlatformInfo } from "./platform-info";
import { CatalogSearch } from "./catalog/search";
import { CartHeaderLink } from "./cart/header";
import { FavoriteHeaderLink } from "./favorites/header";
import { ComparisonHeaderLink } from "./comparison/header";
import { ChatHeaderLink, useChatHeaderUnread } from "./chat/header";
import { useChatActor } from "./chat/hooks";
import { NotificationHeaderLink } from "./notifications/header";
import { useNotifications } from "./notifications/hooks";
import { inboxUnreadCount } from "./navigation-state";

type Disclosure = "inbox" | "account";

export function SiteHeader() {
  const auth = useAuth();
  // A different account/status/role gets fresh disclosure and unread state before paint.
  const identity = `${auth.status}:${auth.user?.id ?? ""}:${auth.user?.status ?? ""}:${auth.user?.role ?? ""}`;
  return <HeaderContent key={identity} />;
}

function HeaderContent() {
  const auth = useAuth(); const platform = usePlatformInfo(); const location = useLocation();
  const actor = useChatActor(); const chat = useChatHeaderUnread(actor); const notifications = useNotifications();
  const unread = inboxUnreadCount(chat, notifications.general.unread?.total ?? null);
  const [disclosure, setDisclosure] = useState<{ kind: Disclosure; route: string } | null>(null);
  const route = `${location.key}:${location.pathname}${location.search}${location.hash}`;
  const open = disclosure?.route === route ? disclosure.kind : null;
  const id = useId(); const inboxId = `${id}-inbox`; const accountId = `${id}-account`;
  const inboxRoot = useRef<HTMLDivElement>(null); const accountRoot = useRef<HTMLDivElement>(null);
  const inboxTrigger = useRef<HTMLButtonElement>(null); const accountTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => { setDisclosure(null); }, [route]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const root = open === "inbox" ? inboxRoot.current : accountRoot.current;
      if (!root?.contains(event.target as Node)) setDisclosure(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("pointerdown", outside); };
  }, [open]);

  const toggle = (kind: Disclosure) => setDisclosure(open === kind ? null : { kind, route });
  const leave = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setDisclosure(null);
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    (open === "inbox" ? inboxTrigger.current : accountTrigger.current)?.focus();
    setDisclosure(null);
  };
  const signedIn = auth.status === "authenticated" && !!auth.user;
  const accountLabel = signedIn ? "Кабінет" : auth.status === "loading" ? "Акаунт" : "Увійти";

  return <header className="marketplace-header">
    <div className="header-layout">
      <Link className="header-brand" to="/" aria-label={`${platform.marketplaceName} — на головну`} title={platform.marketplaceName}>
        <span className="header-brand-icon"><Store size={23} aria-hidden="true" /></span>
        <span className="header-brand-name">{platform.marketplaceName}<span aria-hidden="true">.</span></span>
      </Link>
      <nav className="header-primary" aria-label="Головна навігація">
        <Link to="/catalog"><LayoutGrid size={18} aria-hidden="true" />Каталог</Link>
        <Link to="/stores">Магазини</Link>
      </nav>
      <div className="header-search"><CatalogSearch /></div>
      <div className="header-utilities" onKeyDown={keyDown}>
        {signedIn && <div className="header-disclosure" ref={inboxRoot} onBlur={leave}>
          <button type="button" className="header-trigger" ref={inboxTrigger} aria-expanded={open === "inbox"} aria-controls={inboxId}
            aria-label={`Вхідні: ${unread === null ? "кількість непрочитаних уточнюється" : `${unread} непрочитаних`}`} onClick={() => toggle("inbox")}>
            <Inbox size={20} aria-hidden="true" /><span className="header-trigger-label">Вхідні</span>
            <span className={`header-unread${unread === null ? " header-unread-unknown" : ""}`} aria-hidden="true">{unread === null ? "?" : unread > 99 ? "99+" : unread}</span>
            <ChevronDown className="header-chevron" size={14} aria-hidden="true" />
          </button>
          <div className="header-popover header-inbox-panel" id={inboxId} hidden={open !== "inbox"}>
            <p className="header-group-title">Вхідні</p>
            <nav aria-label="Повідомлення та сповіщення"><ChatHeaderLink unread={chat} /><NotificationHeaderLink /></nav>
          </div>
        </div>}
        <div className="header-cart"><CartHeaderLink /></div>
        <div className="header-disclosure" ref={accountRoot} onBlur={leave}>
          <button type="button" className="header-trigger header-account-trigger" ref={accountTrigger} aria-expanded={open === "account"} aria-controls={accountId}
            aria-label={signedIn ? "Мій кабінет" : "Вхід і особисті розділи"} onClick={() => toggle("account")}>
            <UserRound size={20} aria-hidden="true" /><span className="header-trigger-label">{accountLabel}</span><ChevronDown className="header-chevron" size={14} aria-hidden="true" />
          </button>
          <div className="header-popover header-account-panel" id={accountId} hidden={open !== "account"}>
            <nav aria-label="Особисті розділи">
              <div className="header-link-group">
                <p className="header-group-title">{signedIn ? "Мій кабінет" : "Особистий кабінет"}</p>
                {signedIn ? <><Link to="/account">Огляд кабінету</Link><Link to="/profile">Мій профіль</Link></> : auth.status === "loading" ? <p className="header-session-status" role="status">Завантажуємо обліковий запис…</p> : <><Link to="/login">Увійти</Link><Link to="/register">Зареєструватися</Link></>}
              </div>
              <div className="header-link-group">
                <p className="header-group-title">Мої покупки</p>
                <FavoriteHeaderLink /><ComparisonHeaderLink />
                {signedIn && <><Link to="/orders">Мої замовлення</Link><Link to="/returns">Мої повернення</Link><Link to="/disputes">Мої спори</Link><Link to="/account/reviews">Мої відгуки</Link><Link to="/account/reports">Мої скарги</Link></>}
              </div>
              {signedIn && <div className="header-link-group">
                <p className="header-group-title">Робочий простір</p>
                <Link to="/seller"><Store size={18} aria-hidden="true" />Мій магазин</Link>
                {auth.user?.role === "ADMIN" && auth.user.status === "ACTIVE" && <Link to="/admin">Адмінпанель</Link>}
              </div>}
            </nav>
          </div>
        </div>
      </div>
    </div>
  </header>;
}
