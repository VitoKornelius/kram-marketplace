import nodemailer from "nodemailer";
import { config } from "../config.js";
export type AuthMailType = "PASSWORD_RESET" | "EMAIL_VERIFICATION";
export type AuthMailer = (to: string, type: AuthMailType, token: string) => Promise<void>;
const transport = nodemailer.createTransport({
  host: config.SMTP_HOST, port: config.SMTP_PORT, secure: false,
  connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
  disableFileAccess: true, disableUrlAccess: true,
});
export const sendAuthMail: AuthMailer = async (to, type, token) => {
  const reset = type === "PASSWORD_RESET";
  const url = new URL(reset ? `/reset-password/${token}` : `/verify-email/${token}`, config.APP_ORIGIN).toString();
  await transport.sendMail({ from: config.MAIL_FROM, to,
    subject: reset ? "Крам: відновлення пароля" : "Крам: підтвердження email",
    text: `${reset ? "Щоб установити новий пароль" : "Щоб підтвердити email"}, відкрийте посилання:\n\n${url}\n\nПосилання діє ${reset ? "30 хвилин" : "24 години"} та використовується один раз. Якщо ви не запитували цю дію, ігноруйте лист.`,
  });
};
