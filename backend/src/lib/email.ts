import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';

/**
 * Email from WGO itself (workspace invites, limit warnings), sent with Amazon SES from EMAIL_FROM (template parameter
 * EmailFrom; its domain must be verified in SES). Without EMAIL_FROM nothing is sent: the dashboard still shows
 * invites to the invited person when they sign in.
 */

export interface Email { to: string | string[]; subject: string; text: string }

type Sender = (from: string, mail: Email) => Promise<void>;

let ses: SESv2Client | undefined;
const sesSender: Sender = async (from, mail) => {
  ses ??= new SESv2Client({});
  await ses.send(new SendEmailCommand({
    FromEmailAddress: from,
    Destination: { ToAddresses: Array.isArray(mail.to) ? mail.to : [mail.to] },
    Content: { Simple: { Subject: { Data: mail.subject, Charset: 'UTF-8' }, Body: { Text: { Data: mail.text, Charset: 'UTF-8' } } } },
  }));
};

let sender: Sender = sesSender;
/** Tests: capture mail instead of sending it (null restores SES). */
export const setEmailSender = (s: Sender | null) => { sender = s ?? sesSender; };

export const emailEnabled = (): boolean => !!process.env.EMAIL_FROM;

/** Sends `mail`; false when email is off or SES refused it (logged, never thrown: email is a courtesy, not a step). */
export async function sendEmail(mail: Email): Promise<boolean> {
  const from = process.env.EMAIL_FROM;
  if (!from) return false;
  if (Array.isArray(mail.to) && !mail.to.length) return false;
  try {
    await sender(from, mail);
    return true;
  } catch (err) {
    console.warn('sending email failed', mail.subject, err);
    return false;
  }
}
