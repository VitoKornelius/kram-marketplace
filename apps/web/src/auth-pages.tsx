import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Check, LogOut, Mail, ShieldCheck, Store, UserRound } from "lucide-react";
import { errorMessage, forgotPassword, loadProfile, register, requestVerification, resetPassword, safeReturnUrl, signIn, signOut, useAuth, verifyEmail } from "./auth";
import { Field, Notice, SubmitButton, passwordValidation, useSubmission } from "./components";

export function AuthLayout({ title, description, children, footer }: { title: string; description: string; children: ReactNode; footer?: ReactNode }) {
  return <main className="auth-layout">
    <aside className="auth-story"><Link to="/" className="back-link"><ArrowLeft size={16} aria-hidden="true" />На головну</Link>
      <div className="eyebrow"><span />ВАШ ПРОСТІР У КРАМІ</div>
      <h1>Знайомі речі.<br /><em>Нові історії.</em></h1>
      <p>Один обліковий запис для ваших знахідок і майбутнього магазину.</p>
      <div className="story-note"><ShieldCheck size={22} aria-hidden="true" /><div><strong>Починаємо зі знайомства</strong><span>Знаходьте товари в каталозі, відкривайте магазини та створюйте власний простір для продажу.</span></div></div>
      <span className="story-mark" aria-hidden="true">к.</span>
    </aside>
    <section className="auth-card" aria-labelledby="auth-title"><h2 id="auth-title">{title}</h2><p className="card-description">{description}</p>{children}{footer && <div className="auth-card-footer">{footer}</div>}</section>
  </main>;
}

function ReturnLink({ to, children }: { to: string; children: ReactNode }) {
  const [params] = useSearchParams();
  const returnUrl = safeReturnUrl(params.get("returnUrl"));
  return <Link className="text-link" to={`${to}?returnUrl=${encodeURIComponent(returnUrl)}`}>{children}</Link>;
}

export function LoginPage() {
  const [email, setEmail] = useState(""); const [password, setPassword] = useState("");
  const form = useSubmission(); const navigate = useNavigate(); const [params] = useSearchParams(); const location = useLocation(); const auth = useAuth();
  const notice = typeof location.state?.notice === "string" ? location.state.notice : auth.message;
  if (auth.user) return <Navigate to={safeReturnUrl(params.get("returnUrl"))} replace />;
  return <AuthLayout title="Раді бачити вас" description="Увійдіть, щоб відкрити свій профіль." footer={<>Ще немає облікового запису? <ReturnLink to="/register">Зареєструватися</ReturnLink></>}>
    {notice && <Notice>{notice}</Notice>}
    <form onSubmit={event => { void form.submit(event, async () => { await signIn({ email: email.trim().toLowerCase(), password }); navigate(safeReturnUrl(params.get("returnUrl")), { replace: true }); }); }} aria-busy={form.pending}>
      <Field id="login-email" label="Email" type="email" name="email" autoComplete="username" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} error={form.fields.email} disabled={form.pending} />
      <Field id="login-password" label="Пароль" type="password" name="password" autoComplete="current-password" required maxLength={256} value={password} onChange={event => setPassword(event.target.value)} error={form.fields.password} disabled={form.pending} />
      <div className="form-link-row"><Link className="text-link" to="/forgot-password">Забули пароль?</Link></div>
      {form.error && <Notice kind="error">{form.error}</Notice>}
      <SubmitButton pending={form.pending} busyText="Входимо…">Увійти <ArrowRight size={18} aria-hidden="true" /></SubmitButton>
    </form>
  </AuthLayout>;
}

export function RegisterPage() {
  const [firstName, setFirstName] = useState(""); const [lastName, setLastName] = useState(""); const [email, setEmail] = useState("");
  const [password, setPassword] = useState(""); const [confirmation, setConfirmation] = useState("");
  const form = useSubmission(); const navigate = useNavigate(); const [params] = useSearchParams(); const auth = useAuth();
  if (auth.user) return <Navigate to={safeReturnUrl(params.get("returnUrl"))} replace />;
  return <AuthLayout title="Вітаємо у Крамі" description="Створіть обліковий запис. Це займе лише хвилину." footer={<>Уже з нами? <ReturnLink to="/login">Увійти</ReturnLink></>}>
    <form onSubmit={event => { void form.submit(event, async () => {
      passwordValidation(password, confirmation);
      await register({ firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim().toLowerCase(), password });
      navigate(safeReturnUrl(params.get("returnUrl")), { replace: true });
    }); }} aria-busy={form.pending}>
      <div className="field-pair">
        <Field id="register-first-name" label="Ім’я" name="firstName" autoComplete="given-name" required maxLength={80} value={firstName} onChange={event => setFirstName(event.target.value)} error={form.fields.firstName} disabled={form.pending} />
        <Field id="register-last-name" label="Прізвище" name="lastName" autoComplete="family-name" required maxLength={80} value={lastName} onChange={event => setLastName(event.target.value)} error={form.fields.lastName} disabled={form.pending} />
      </div>
      <Field id="register-email" label="Email" type="email" name="email" autoComplete="username" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} error={form.fields.email} disabled={form.pending} />
      <Field id="register-password" label="Пароль" type="password" name="password" autoComplete="new-password" required minLength={12} maxLength={256} hint="Від 12 до 128 символів. Можна використати довгу фразу." value={password} onChange={event => setPassword(event.target.value)} error={form.fields.password} disabled={form.pending} />
      <Field id="register-confirmation" label="Повторіть пароль" type="password" name="confirmation" autoComplete="new-password" required minLength={12} maxLength={256} value={confirmation} onChange={event => setConfirmation(event.target.value)} error={form.fields.confirmation} disabled={form.pending} />
      {form.error && <Notice kind="error">{form.error}</Notice>}
      <SubmitButton pending={form.pending} busyText="Створюємо профіль…">Створити обліковий запис <ArrowRight size={18} aria-hidden="true" /></SubmitButton>
    </form>
  </AuthLayout>;
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState(""); const [sent, setSent] = useState(false); const form = useSubmission();
  return <AuthLayout title={sent ? "Перевірте свою пошту" : "Відновлення пароля"} description={sent ? "Можливо, лист уже чекає на вас." : "Вкажіть email свого облікового запису — ми надішлемо посилання для нового пароля."} footer={<Link className="text-link" to="/login">Повернутися до входу</Link>}>
    {sent ? <div className="success-content"><Mail size={36} aria-hidden="true" /><Notice kind="success">Якщо цей email зареєстровано, ви отримаєте лист із подальшими діями.</Notice><p>Перевірте також папку «Спам». Посилання діє 30 хвилин. Новий запит скасує попереднє посилання.</p><button className="button button-secondary full-width" onClick={() => setSent(false)}>Надіслати ще раз або змінити email</button></div> :
      <form onSubmit={event => { void form.submit(event, async () => { await forgotPassword(email.trim().toLowerCase()); setSent(true); }); }} aria-busy={form.pending}>
        <Field id="forgot-email" label="Email" type="email" name="email" autoComplete="email" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} error={form.fields.email} disabled={form.pending} />
        {form.error && <Notice kind="error">{form.error}</Notice>}
        <SubmitButton pending={form.pending} busyText="Надсилаємо…">Надіслати посилання</SubmitButton>
      </form>}
  </AuthLayout>;
}

const validToken = (token: string | undefined): token is string => typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);

export function ResetPasswordPage() {
  const { token } = useParams(); const [password, setPassword] = useState(""); const [confirmation, setConfirmation] = useState("");
  const form = useSubmission(); const navigate = useNavigate();
  return <AuthLayout title="Новий пароль" description="Оберіть новий пароль для свого облікового запису." footer={<Link className="text-link" to="/forgot-password">Запросити нове посилання</Link>}>
    {!validToken(token) ? <Notice kind="error">У посиланні немає коректного коду відновлення. Запросіть новий лист.</Notice> :
      <form onSubmit={event => { void form.submit(event, async () => {
        passwordValidation(password, confirmation); await resetPassword(token, password);
        navigate("/login", { replace: true, state: { notice: "Пароль змінено. Усі попередні сесії завершено. Увійдіть із новим паролем." } });
      }); }} aria-busy={form.pending}>
        <Field id="reset-password" label="Новий пароль" type="password" name="password" autoComplete="new-password" required minLength={12} maxLength={256} hint="Від 12 до 128 символів." value={password} onChange={event => setPassword(event.target.value)} error={form.fields.password} disabled={form.pending} />
        <Field id="reset-confirmation" label="Повторіть новий пароль" type="password" name="confirmation" autoComplete="new-password" required minLength={12} maxLength={256} value={confirmation} onChange={event => setConfirmation(event.target.value)} error={form.fields.confirmation} disabled={form.pending} />
        <p className="form-note">Після зміни пароля потрібно буде увійти знову на всіх пристроях.</p>
        {form.error && <Notice kind="error">{form.error}</Notice>}
        <SubmitButton pending={form.pending} busyText="Зберігаємо пароль…">Зберегти новий пароль</SubmitButton>
      </form>}
  </AuthLayout>;
}

export function VerifyEmailPage() {
  const { token } = useParams(); const form = useSubmission(); const navigate = useNavigate(); const location = useLocation(); const auth = useAuth();
  const verified = location.state?.verified === true;
  return <AuthLayout title={verified ? "Email підтверджено" : "Підтвердження email"} description={verified ? "Дякуємо! Вашу адресу електронної пошти підтверджено." : "Натисніть кнопку, щоб підтвердити адресу зі свого листа."} footer={<Link className="text-link" to={auth.user ? "/profile" : "/login"}>{auth.user ? "До профілю" : "Перейти до входу"}</Link>}>
    {verified ? <div className="success-content"><Check size={40} aria-hidden="true" /><Notice kind="success">Готово. Ви можете повернутися до свого профілю.</Notice></div> : !validToken(token) ? <Notice kind="error">Посилання неповне або некоректне. Увійдіть до профілю та запросіть новий лист для підтвердження.</Notice> :
      <form onSubmit={event => { void form.submit(event, async () => {
        await verifyEmail(token);
        if (auth.user) await loadProfile().catch(() => undefined);
        navigate("/verify-email", { replace: true, state: { verified: true } });
      }); }} aria-busy={form.pending}>
        <p className="form-note">Посилання діє 24 години та може бути використане лише один раз.</p>
        {form.error && <Notice kind="error">{form.error}</Notice>}
        <SubmitButton pending={form.pending} busyText="Підтверджуємо…">Підтвердити email</SubmitButton>
      </form>}
  </AuthLayout>;
}

export function ProfilePage() {
  const auth = useAuth(); const navigate = useNavigate(); const action = useSubmission();
  const [profileError, setProfileError] = useState<string | null>(null); const [mailSent, setMailSent] = useState(false);
  useEffect(() => {
    let mounted = true;
    const update = () => { void loadProfile().then(() => { if (mounted) setProfileError(null); }).catch(error => { if (mounted) setProfileError(errorMessage(error)); }); };
    update(); window.addEventListener("focus", update);
    return () => { mounted = false; window.removeEventListener("focus", update); };
  }, []);
  const user = auth.user;
  if (!user) return null;
  const logout = (all: boolean) => { void action.submit(null, async () => {
    await signOut(all); navigate("/login", { replace: true, state: { notice: all ? "Ви вийшли з облікового запису на всіх пристроях." : "Ви вийшли з облікового запису." } });
  }); };
  return <main className="profile-page">
    <div className="eyebrow"><span />ОСОБИСТИЙ ПРОСТІР</div>
    <div className="page-heading"><div><h1>Вітаємо, {user.firstName}.</h1><p>Ваш профіль і налаштування безпеки.</p></div><span className={`role-pill ${user.role === "ADMIN" ? "role-admin" : ""}`}><UserRound size={16} aria-hidden="true" />{user.role === "ADMIN" ? "Адміністратор" : "Користувач"}</span></div>
    {user.status === "BLOCKED" && <Notice kind="warning"><strong>Обліковий запис заблоковано. Доступ обмежено.</strong><p>Причина: {user.blockedReason || "Причину не вказано."}</p><p>Доступні профіль, історія та дозволені дії щодо наявних зобов’язань. Нові покупки, створення магазину та розмов, а також адміністративні дії недоступні.</p></Notice>}
    {profileError && <Notice kind="error">{profileError} <button className="inline-button" onClick={() => { void loadProfile().then(() => setProfileError(null)).catch(error => setProfileError(errorMessage(error))); }}>Оновити профіль</button></Notice>}
    {action.error && <Notice kind="error">{action.error}</Notice>}
    <div className="profile-grid">
      <section className="panel"><div className="panel-heading"><UserRound size={21} aria-hidden="true" /><h2>Особисті дані</h2></div>
        <dl className="profile-details"><div><dt>Ім’я та прізвище</dt><dd>{user.firstName} {user.lastName}</dd></div><div><dt>Email</dt><dd>{user.email}</dd></div><div><dt>Стан облікового запису</dt><dd><span className={`status-pill ${user.status === "BLOCKED" ? "status-blocked" : ""}`}>{user.status === "BLOCKED" ? "Обмежений доступ" : "Активний"}</span></dd></div><div><dt>З нами з</dt><dd>{new Intl.DateTimeFormat("uk-UA", { day: "numeric", month: "long", year: "numeric" }).format(new Date(user.createdAt))}</dd></div></dl>
        <div className="profile-store-links"><Link className="button button-primary" to="/seller"><Store size={17} aria-hidden="true" />{user.status === "BLOCKED" ? "Переглянути мій магазин" : "Мій магазин"}<ArrowRight size={17} aria-hidden="true" /></Link>{user.role === "ADMIN" && user.status === "ACTIVE" && <><Link className="text-link" to="/admin/stores">Модерація магазинів <ArrowRight size={16} aria-hidden="true" /></Link><Link className="text-link" to="/admin/categories">Категорії та характеристики <ArrowRight size={16} aria-hidden="true" /></Link></>}</div>
      </section>
      <section className="panel"><div className="panel-heading"><ShieldCheck size={21} aria-hidden="true" /><h2>Безпека</h2></div>
        <div className="security-section"><h3>Email {user.emailVerifiedAt ? "підтверджено" : "ще не підтверджено"}</h3>
          {user.emailVerifiedAt ? <p className="verified-line"><Check size={18} aria-hidden="true" />Адресу електронної пошти перевірено.</p> : <><p>Підтвердіть адресу за посиланням із листа. Профілем можна користуватися вже зараз.</p><button className="button button-secondary" disabled={action.pending} onClick={() => { void action.submit(null, async () => { await requestVerification(); setMailSent(true); }); }}>{action.pending ? "Зачекайте…" : mailSent ? "Надіслати повторно" : "Надіслати лист"}</button></>}
          {mailSent && !user.emailVerifiedAt && <Notice kind="success">Якщо запит можна виконати, лист буде надіслано. Перевірте вхідні та «Спам». Нове посилання діє 24 години.</Notice>}
        </div>
        <div className="security-section"><h3>Сповіщення</h3><p>Системні події завжди доступні у вашому центрі сповіщень.</p><Link className="text-link" to="/account/notification-settings">Налаштування сповіщень</Link></div>
        <div className="security-section"><h3>Пароль</h3><p>Щоб змінити пароль, отримайте посилання на свою електронну пошту.</p><Link className="text-link" to="/forgot-password">Змінити пароль <ArrowRight size={16} aria-hidden="true" /></Link></div>
        <div className="security-section"><h3>Сесії</h3><p>Завершіть поточну сесію або вийдіть з облікового запису на всіх пристроях.</p><div className="session-actions"><button className="button button-secondary" disabled={action.pending} onClick={() => logout(false)}><LogOut size={16} aria-hidden="true" />Вийти</button><button className="button button-danger" disabled={action.pending} onClick={() => logout(true)}>Вийти на всіх пристроях</button></div></div>
      </section>
    </div>
  </main>;
}
