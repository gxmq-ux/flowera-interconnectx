import { config } from './config';

/**
 * Sends transactional mail via SMTP_URL (e.g. smtps://user:pass@smtp.example.com:465).
 * Without SMTP configured the message is written to the server log so password resets
 * remain usable in local development; this is stated in the README and .env.example.
 */
export async function sendMail(to: string, subject: string, text: string) {
  if (!config.smtp.url) {
    console.log(`\n[mail:dev] SMTP_URL not set. Message for ${to}\nSubject: ${subject}\n${text}\n`);
    return;
  }
  const nodemailer = await import('nodemailer');
  const transport = nodemailer.default.createTransport(config.smtp.url);
  await transport.sendMail({ from: config.smtp.from, to, subject, text });
}
