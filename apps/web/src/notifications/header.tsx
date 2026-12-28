import { Link } from "react-router-dom";
import { Bell } from "lucide-react";
import { useNotificationActor, useNotifications } from "./hooks";
import "./notifications.css";

export function NotificationHeaderLink() {
  const actor = useNotificationActor(); const state = useNotifications();
  return <Link className="nav-profile notification-header" to="/notifications" aria-label={`Сповіщення${state.general.unread ? `: ${state.general.unread.total} непрочитаних` : ""}`}><Bell size={18} aria-hidden="true" /><span>Сповіщення</span>{actor && <span className="notification-badge">{state.general.unread?.total ?? "?"}</span>}</Link>;
}
