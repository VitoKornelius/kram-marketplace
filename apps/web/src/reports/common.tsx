import { Link } from "react-router-dom";
import type { OwnReport, ReportResolutionAction, ReportTarget, ReportTargetType } from "@marketplace/shared";
import { ApiError, errorMessage } from "../auth";
import { Notice } from "../components";
import { reportStore, useReports } from "./hooks";
import { existingReportId, validReportId } from "./state";
import "./reports.css";

export const targetLabels: Record<ReportTargetType, string> = { PRODUCT: "Товар", STORE: "Магазин", PRODUCT_REVIEW: "Відгук про товар", STORE_REVIEW: "Відгук про магазин", REVIEW_REPLY: "Відповідь магазину", MESSAGE: "Повідомлення" };
export const statusLabels = { OPEN: "Відкрита", UNDER_REVIEW: "На розгляді", RESOLVED: "Розглянута", REJECTED: "Відхилена" };
export const reasonLabels = { FRAUD: "Шахрайство", PROHIBITED_ITEM: "Заборонений товар", WRONG_CATEGORY: "Неправильна категорія", MISLEADING_DESCRIPTION: "Оманливий опис", ABUSIVE_CONTENT: "Образливий вміст", SPAM: "Спам", PERSONAL_DATA: "Особисті дані", IRRELEVANT_CONTENT: "Не стосується теми", POLICY_VIOLATION: "Порушення правил", OTHER: "Інше" };
export const actionLabels = { TAKE: "Взяти на розгляд", REJECT: "Відхилити скаргу", RESOLVE: "Зберегти рішення" };
export const resolutionLabels: Record<ReportResolutionAction, string> = { NO_ACTION: "Без санкції", PRODUCT_BLOCKED: "Товар заблоковано", STORE_BLOCKED: "Магазин заблоковано", REVIEW_HIDDEN: "Відгук приховано", REVIEW_REPLY_HIDDEN: "Відповідь приховано", MESSAGE_VIOLATION_RECORDED: "Порушення зафіксовано. Повідомлення збережено в історії." };
export const sanctionLabels: Record<ReportTargetType, string> = { PRODUCT: "Заблокувати товар", STORE: "Заблокувати магазин", PRODUCT_REVIEW: "Приховати відгук", STORE_REVIEW: "Приховати відгук", REVIEW_REPLY: "Приховати відповідь", MESSAGE: "Зафіксувати порушення" };
export const reportDate = (value: string) => new Date(value).toLocaleString("uk-UA");
export function reportTargetUrl(target: ReportTarget) {
  const url = target.url;
  if (!target.available || !url || !url.startsWith("/") || url.startsWith("//") || /[\\\u0000-\u0020]/.test(url)) return null;
  try { const decoded = decodeURIComponent(url); return decoded.startsWith("//") || /[\\\u0000-\u0020]/.test(decoded) ? null : url; } catch { return null; }
}
export function ReportTargetLink({ target }: { target: ReportTarget }) {
  const url = reportTargetUrl(target);
  return <p>{targetLabels[target.type]}: {url ? <Link to={url}>{target.label}</Link> : <span>{target.label} · Перехід недоступний</span>}</p>;
}
export function ReportFacts({ report }: { report: OwnReport }) {
  return <><p><span className={`report-status report-status-${report.status.toLowerCase()}`}>{statusLabels[report.status]}</span></p><ReportTargetLink target={report.target} /><dl className="report-facts"><div><dt>Створено</dt><dd><time dateTime={report.createdAt}>{reportDate(report.createdAt)}</time></dd></div><div><dt>Причина</dt><dd>{reasonLabels[report.reason]}</dd></div></dl><h2>Опис скарги</h2><p className="report-plain">{report.description}</p>{report.resolutionAction && <section className="report-resolution"><h2>Рішення</h2><p>{resolutionLabels[report.resolutionAction]}</p><p className="report-plain">{report.resolutionReason}</p>{report.resolvedAt && <time dateTime={report.resolvedAt}>{reportDate(report.resolvedAt)}</time>}</section>}</>;
}
export function ReportFailure({ error }: { error: unknown }) {
  const existing = existingReportId(error);
  return <Notice kind="error">{error instanceof ApiError && error.status === 404 ? "Скаргу або об’єкт не знайдено чи він недоступний у цьому обліковому записі." : error instanceof Error ? error.message : errorMessage(error)}{error instanceof ApiError && !!error.details?.length && <ul>{error.details.map((detail, index) => <li key={`${detail.field}:${index}`}>{detail.field === "description" ? "Опис" : detail.field === "reason" ? "Причина" : "Дані скарги"}: {detail.message}</li>)}</ul>}{existing && <p><Link to={`/account/reports/${existing}`}>Переглянути мою відкриту скаргу</Link></p>}{error instanceof ApiError && error.status === 409 && ["VERSION_CONFLICT", "STATUS_CONFLICT"].includes(error.code) && <p>Стан скарги або об’єкта змінився. Перегляньте оновлені дані та підтвердьте нове рішення.</p>}</Notice>;
}
export function ReportFeedback() {
  const state = useReports(); if (state.phase === "idle") return null;
  const receiptId = state.result && validReportId(state.result.id) ? state.result.id : null;
  return <aside className="report-feedback" aria-label="Результат дії зі скаргою">{state.phase === "error" ? <ReportFailure error={state.error} /> : <Notice kind={state.phase === "confirmed" ? "success" : "warning"}>{state.phase === "pending" ? <p>Зберігаємо скаргу або рішення…</p> : state.phase === "confirmed" ? <><p>{state.command?.action === "CREATE" ? "Скаргу прийнято. Вона не приховує об’єкт автоматично." : "Рішення збережено. Оновлюємо поточні дані."}</p>{receiptId && <p><Link to={`${state.command?.action === "CREATE" ? "/account/reports" : "/admin/reports"}/${receiptId}`}>{state.result?.publicNumber ?? "Переглянути скаргу"}</Link></p>}</> : <><p>Результат запиту ще не підтверджено. Початкові дані та ключ збережено у цій вкладці; нові дії зі скаргами призупинені.</p>{!!state.error && <p>{errorMessage(state.error)}</p>}<button type="button" className="button button-primary" disabled={!state.active || state.denied || state.command?.action !== "CREATE" && !state.admin} onClick={() => { void reportStore.retry(); }}>Уточнити результат початкового запиту</button><p>Не закривайте вкладку. Якщо обліковий запис змінився, увійдіть у попередній для уточнення результату.</p></>}</Notice>}{(state.phase === "error" || state.phase === "confirmed" && state.command?.action === "CREATE") && <button type="button" className="button button-secondary" onClick={() => reportStore.acknowledge()}>Закрити повідомлення</button>}</aside>;
}
