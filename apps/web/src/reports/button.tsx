import { useId, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { REPORT_REASONS_BY_TARGET, type ReportReason, type ReportTargetType } from "@marketplace/shared";
import { useAuth } from "../auth";
import { Notice } from "../components";
import { reasonLabels, targetLabels } from "./common";
import { reportStore, useReports } from "./hooks";
import { reportLocked, validReportText } from "./state";

export function ReportButton({ targetType, targetId, authorId }: { targetType: ReportTargetType; targetId: string; authorId?: string }) {
  const auth = useAuth(); const location = useLocation();
  if (authorId && auth.user?.id === authorId) return null;
  if (auth.status === "loading" || auth.status === "unavailable") return null;
  if (auth.status !== "authenticated" || !auth.user) return <Link className="text-link report-link" to={`/login?${new URLSearchParams({ returnUrl: `${location.pathname}${location.search}${location.hash}` })}`}>Увійти та поскаржитися</Link>;
  if (auth.user.status !== "ACTIVE") return null;
  return <ReportLauncher key={`${auth.user.id}:${auth.user.status}:${auth.user.role}:${targetType}:${targetId}`} targetType={targetType} targetId={targetId} />;
}
function ReportLauncher({ targetType, targetId }: { targetType: ReportTargetType; targetId: string }) {
  const [open, setOpen] = useState(false); const id = useId();
  return <div className="report-launcher"><button className="button button-secondary report-link" type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>{open ? "Закрити форму скарги" : "Поскаржитися"}</button>{open && <section id={id} className="report-dialog" role="dialog" aria-modal="false" aria-labelledby={`${id}-title`}><ReportCreateForm targetType={targetType} targetId={targetId} titleId={`${id}-title`} onClose={() => setOpen(false)} /></section>}</div>;
}
export function ReportCreateForm({ targetType, targetId, titleId, onClose }: { targetType: ReportTargetType; targetId: string; titleId: string; onClose: () => void }) {
  const state = useReports(); const id = useId(); const [reason, setReason] = useState<ReportReason | "">(""); const [description, setDescription] = useState("");
  const disabled = reportLocked(state); const valid = !!reason && REPORT_REASONS_BY_TARGET[targetType].includes(reason) && validReportText(description);
  return <form onSubmit={event => { event.preventDefault(); if (!disabled && valid && reason) void reportStore.run({ action: "CREATE", body: { targetType, targetId, reason, description: description.trim() } }); }}><h3 id={titleId}>Поскаржитися: {targetLabels[targetType].toLowerCase()}</h3><p>Скарга надійде модератору. Вона не приховує об’єкт і не змінює його оцінки автоматично.</p><div className="field"><label htmlFor={`${id}-reason`}>Причина *</label><select id={`${id}-reason`} value={reason} required disabled={disabled} onChange={event => setReason(event.target.value as ReportReason)}><option value="">Оберіть причину</option>{REPORT_REASONS_BY_TARGET[targetType].map(value => <option key={value} value={value}>{reasonLabels[value]}</option>)}</select></div><div className="field"><label htmlFor={`${id}-description`}>Опис *</label><textarea id={`${id}-description`} value={description} required rows={5} disabled={disabled} aria-describedby={`${id}-hint`} onChange={event => setDescription(event.target.value)} /><small id={`${id}-hint`}>{Array.from(description.trim()).length} / 2000 символів. Опишіть проблему звичайним текстом.</small></div>{description && !validReportText(description) && <Notice kind="error">Вкажіть від 1 до 2000 символів без службових знаків.</Notice>}<div className="report-actions"><button type="button" className="button button-secondary" onClick={onClose}>Закрити</button><button type="submit" className="button button-primary" disabled={disabled || !valid}>Надіслати скаргу</button></div></form>;
}
