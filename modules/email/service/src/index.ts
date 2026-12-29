// @devresponse/voice-email-service (W2-EMAIL): the email channel with an organization's contacts —
// mailboxes, threads and mails, sending through the Mailer interface, the inbound webhook, bounces and
// suppressions, the inbox's replies and retention. Staff notices (chat, appointments, voicemail,
// credentials, billing) don't go through it: they use withFailover('email') directly.

export { consumers, emailContactsConsumer, emailInboxRepliesConsumer, InboxReplySchema } from './consumers.ts';
export { contactFor, relinkThreads } from './contacts.ts';
export { env as emailEnv } from './env.ts';
export { EMAIL_EVENTS, identitiesOf } from './events.ts';
export { InboundBounceSchema, InboundMailSchema, takeInbound } from './inbound.ts';
export { jobs, purgeEmail, purgeOrgEmail, retentionJob } from './jobs.ts';
export { routes } from './routes.ts';
export { type EmailRuntime, setEmailRuntime } from './runtime.ts';
export type { EmailDb, EmailTrx } from './scope.ts';
export { createEmailService, queueMail, SEND_RETRY_LIMIT, sendJob, sendMail } from './send.ts';
