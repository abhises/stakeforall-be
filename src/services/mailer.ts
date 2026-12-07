/**
 * Outgoing email (Namecheap Private Email in production).
 *
 * Settings: SMTP_HOST, SMTP_PORT (465 = TLS, 587 = STARTTLS), SMTP_USER, SMTP_PASS,
 * MAIL_FROM (e.g. "Stakeforall <hello@stakeforall.com>"), ADMIN_NOTIFY_TO (where new
 * applications are announced; defaults to the admins' emails) and APP_URL (links in emails).
 *
 * Without SMTP_HOST (local development) emails are printed to the console instead of sent.
 * Sending never throws: a failed email is logged and reported as `false`, so it can't
 * break the request that triggered it.
 */
import nodemailer, { type Transporter } from "nodemailer";

const HOST = process.env.SMTP_HOST?.trim() || null;
const PORT = Number(process.env.SMTP_PORT || 465);
const FROM = process.env.MAIL_FROM || "Stakeforall <hello@stakeforall.com>";
export const APP_URL = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
export const ADMIN_NOTIFY_TO = process.env.ADMIN_NOTIFY_TO?.trim() || null;

let transport: Transporter | null = null;
const smtp = () =>
  (transport ??= nodemailer.createTransport({
    host: HOST!,
    port: PORT,
    secure: PORT === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  }));

export const mailConfigured = () => HOST !== null;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A short email in the site's black/lime look: a heading, paragraphs and an optional button. */
function layout(opts: { heading: string; paragraphs: string[]; button?: { label: string; url: string }; footer?: string }) {
  const p = opts.paragraphs.map((t) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#3a3a3f">${esc(t)}</p>`).join("");
  const button = opts.button
    ? `<p style="margin:22px 0"><a href="${esc(opts.button.url)}" style="display:inline-block;background:#d4ec5c;color:#0b0b0f;font-weight:700;text-decoration:none;padding:12px 20px;border-radius:10px">${esc(opts.button.label)}</a></p>
       <p style="margin:0 0 14px;font-size:12px;color:#8a8a90">Or open this link: <br><a href="${esc(opts.button.url)}" style="color:#8a8a90">${esc(opts.button.url)}</a></p>`
    : "";
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f2;font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:560px;margin:0 auto;padding:28px 16px">
    <div style="background:#0b0b0f;color:#fff;border-radius:14px 14px 0 0;padding:18px 24px;font-weight:700;font-size:18px">stakeforall</div>
    <div style="background:#fff;border-radius:0 0 14px 14px;padding:26px 24px">
      <h1 style="margin:0 0 16px;font-size:22px;color:#0b0b0f">${esc(opts.heading)}</h1>${p}${button}
    </div>
    <p style="font-size:12px;color:#8a8a90;margin:14px 4px">${esc(opts.footer ?? "Stakeforall · Helsinki region · Europe")}</p>
  </div></body></html>`;
  const text = [opts.heading, "", ...opts.paragraphs, ...(opts.button ? ["", `${opts.button.label}: ${opts.button.url}`] : [])].join("\n");
  return { html, text };
}

export async function sendMail(to: string | string[], subject: string, body: Parameters<typeof layout>[0], replyTo?: string) {
  const { html, text } = layout(body);
  if (!HOST) {
    console.log(`[mail] (not sent, SMTP_HOST unset) to=${[to].flat().join(",")} subject="${subject}"\n${text}`);
    return false;
  }
  try {
    await smtp().sendMail({ from: FROM, to, subject, html, text, replyTo });
    return true;
  } catch (e) {
    console.error(`[mail] failed to send "${subject}" to ${[to].flat().join(",")}:`, (e as Error).message);
    return false;
  }
}
