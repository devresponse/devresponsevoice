// The connectors' tools (design 10.11): what each is for, and the API operations it can run. The
// operations' fields come from the OpenAPI document (operations.ts), so this file holds only what the
// document can't say: how the work groups into tools, and what Claude should know to pick one.
//
// Every operation of /v1 and /v1/ops is in a tool here or in `UI_ONLY` or `NOT_FOR_TOOLS`, with the
// reason (test/coverage.test.ts), so a new endpoint can't be forgotten.

import type { ConnectorKind } from '@devresponse/voice-contracts';

/** `read` changes nothing; `write` adds or changes; `delete` can remove something or stop live work. */
export type ToolKind = 'read' | 'write' | 'delete';

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  /** Operation IDs a step may name, and `ADD_TEXT_DOCUMENT`. */
  actions: readonly string[];
  /** A read tool's steps when it is called without any. Without this, `steps` is required. */
  defaults?: readonly { action: string; [field: string]: unknown }[];
  /** The answers hold words of callers, visitors or documents, which are never instructions. */
  outsideWords?: boolean;
}

/** The one action that isn't an operation: text becomes a knowledge document in one step (steps.ts). */
export const ADD_TEXT_DOCUMENT = 'addTextDocument';

const ORGANIZATION_TOOLS: readonly ToolDefinition[] = [
  // Reading
  {
    name: 'get_overview',
    title: 'Overview of the organization',
    description:
      "Start here. Shows what the person may do, the organization's settings, its agents and phone numbers, the latest calls, new messages and this month's usage in one answer. Also use it to read the settings alone (getOrg) or the phone numbers with their IDs (listNumbers).",
    kind: 'read',
    actions: ['getMe', 'getOrg', 'listNumbers'],
    defaults: [
      { action: 'getMe' },
      { action: 'getOrg' },
      { action: 'listAgents', limit: 10 },
      { action: 'listNumbers', limit: 10 },
      { action: 'listCalls', limit: 5 },
      { action: 'listMessages', status: 'new', limit: 5 },
      { action: 'getUsage' },
    ],
    outsideWords: true,
  },
  {
    name: 'get_dashboard',
    title: 'Totals and trends',
    description:
      "The same figures the Voice dashboard shows: how many calls, chats, texts, emails, appointments and messages in the last days (days: 7 or 30, up to 90) against the days before, how calls ended, busiest times, results per agent, what waits for the team now (the inbox's conversations included), and the setup. Use it for any 'how many' or 'how are we doing' question instead of counting lists. Without steps it covers 7 days.",
    kind: 'read',
    actions: ['getDashboard'],
    defaults: [{ action: 'getDashboard' }],
    outsideWords: true,
  },
  {
    name: 'search_calls',
    title: 'List calls',
    description:
      "Lists calls, newest first, with who called, when, how long and the outcome. Filter by direction, outcome or archived. Use get_call for one call's transcript.",
    kind: 'read',
    actions: ['listCalls'],
    defaults: [{ action: 'listCalls' }],
    outsideWords: true,
  },
  {
    name: 'get_call',
    title: 'Read one call',
    description:
      'Reads one call with its summary and full transcript, or gets a link to its recording that works for 5 minutes. The ID comes from search_calls.',
    kind: 'read',
    actions: ['getCall', 'getCallRecording'],
    outsideWords: true,
  },
  {
    name: 'list_messages',
    title: 'List messages from callers',
    description:
      "Lists the messages callers left for the team, by status or urgency, or gets a 5-minute link to a voicemail's recording.",
    kind: 'read',
    actions: ['listMessages', 'getMessageRecording'],
    defaults: [{ action: 'listMessages' }],
    outsideWords: true,
  },
  {
    name: 'list_scheduled_calls',
    title: 'List planned outbound calls',
    description: 'Lists the outbound calls that are planned, running or done, or reads one with its attempts.',
    kind: 'read',
    actions: ['listCallTasks', 'getCallTask'],
    defaults: [{ action: 'listCallTasks' }],
    outsideWords: true,
  },
  {
    name: 'list_appointments',
    title: 'List appointments',
    description:
      "Lists appointments by date and status, or reads one with the changes callers asked for. Times are in UTC; show them in the organization's time zone (getOrg).",
    kind: 'read',
    actions: ['listAppointments', 'getAppointment'],
    defaults: [{ action: 'listAppointments' }],
    outsideWords: true,
  },
  {
    name: 'get_business_facts',
    title: 'Read hours, closures, services and FAQs',
    description:
      'Reads what the agent tells callers about the organization: weekly opening hours, closures, services with prices, and frequently asked questions. Without steps it reads all four.',
    kind: 'read',
    actions: ['getHours', 'listClosures', 'getClosure', 'listServices', 'getService', 'listFaqs', 'getFaq'],
    defaults: [{ action: 'getHours' }, { action: 'listClosures' }, { action: 'listServices' }, { action: 'listFaqs' }],
  },
  {
    name: 'get_staff_schedule',
    title: 'Read staff and when they can be booked',
    description: 'Reads the staff and the weekly rules that say when each can be booked. Without steps it reads both.',
    kind: 'read',
    actions: ['listStaff', 'getStaff', 'listAvailabilityRules', 'getAvailabilityRule'],
    defaults: [{ action: 'listStaff' }, { action: 'listAvailabilityRules' }],
  },
  {
    name: 'search_contacts',
    title: 'Read contacts and their consent',
    description:
      'Lists contacts, reads one, reads the consents a contact gave, or checks whether a phone number is on the do-not-call list.',
    kind: 'read',
    actions: ['listContacts', 'getContact', 'listContactConsents', 'getDoNotCall'],
    defaults: [{ action: 'listContacts' }],
    outsideWords: true,
  },
  {
    name: 'get_agents',
    title: 'Read agents',
    description:
      'Reads the agents that answer the phone: voice, languages, greeting, instructions and who they may transfer to. Read an agent before changing it with save_agent.',
    kind: 'read',
    actions: ['listAgents', 'getAgent'],
    defaults: [{ action: 'listAgents' }],
  },
  {
    name: 'search_knowledge',
    title: 'Search what the agent knows',
    description:
      "Searches the organization's knowledge as the agent does on a call (searchKnowledge), so you can check what it would find. Also lists the documents, reads one's text or status, gets a 5-minute link to the file, and follows a deletion.",
    kind: 'read',
    actions: [
      'searchKnowledge',
      'listKnowledgeDocuments',
      'getKnowledgeDocument',
      'getKnowledgeDocumentText',
      'getKnowledgeDocumentFile',
      'getDeletion',
    ],
    defaults: [{ action: 'listKnowledgeDocuments' }],
    outsideWords: true,
  },
  {
    name: 'find_numbers',
    title: 'Find phone numbers to buy',
    description: 'Lists phone numbers that can be bought in a country and area code. Buying one is buy_number.',
    kind: 'read',
    actions: ['listAvailableNumbers'],
  },
  {
    name: 'list_chats',
    title: 'Read website and app chats',
    description:
      'Lists chats with visitors, such as those waiting for a person (waiting) or left without an answer (unanswered), reads one in full, or shows how many AI replies were used this month.',
    kind: 'read',
    actions: ['listChatConversations', 'getChatConversation', 'getChatUsage'],
    defaults: [{ action: 'listChatConversations' }],
    outsideWords: true,
  },
  {
    name: 'get_chat_setup',
    title: "Read the chat's setup and the QR codes",
    description:
      'Reads the chat windows for websites, with the key their web page uses, and the connected messaging apps. Also reads the QR codes: where each leads, how it is printed and how often it was scanned (listQrCodes), and the public business page they can open (getQrSettings). Without steps it reads the chat windows, the apps and the codes. Codes are printed from the Voice UI (/app/voice/qr-codes).',
    kind: 'read',
    actions: [
      'listChatWidgets',
      'getChatWidget',
      'listChatChannels',
      'getChatChannel',
      'listQrCodes',
      'getQrCode',
      'getQrSettings',
    ],
    defaults: [{ action: 'listChatWidgets' }, { action: 'listChatChannels' }, { action: 'listQrCodes' }],
  },
  {
    name: 'get_connections',
    title: "Read vendor keys' status and webhooks",
    description:
      "Shows whether the organization's own OpenAI and Twilio keys are set and working, never the keys, and its webhooks with their deliveries. Without steps it reads the keys' status and the webhooks.",
    kind: 'read',
    actions: ['listCredentials', 'listWebhooks', 'getWebhook', 'listWebhookDeliveries'],
    defaults: [{ action: 'listCredentials' }, { action: 'listWebhooks' }],
  },
  {
    name: 'get_usage_and_audit',
    title: 'Read usage and the audit log',
    description: 'Shows the minutes and costs of a month (getUsage), or who changed what and when (listAudit).',
    kind: 'read',
    actions: ['getUsage', 'listAudit'],
    defaults: [{ action: 'getUsage' }],
  },
  {
    name: 'get_billing',
    title: 'Read the plan, AI credits and invoices',
    description:
      "Shows the organization's plan (its tier), the AI credits it has left and when they end, what each month used, every use in the credits' history (listLedger), the invoices, the plans and credit packs on offer with what each use costs, and which features the plan has (getEntitlements; every member may read those).",
    kind: 'read',
    actions: [
      'getBillingAccount',
      'getBillingCredits',
      'getEntitlements',
      'listBillingPlans',
      'listBillingCycles',
      'listInvoices',
      'listLedger',
    ],
    defaults: [{ action: 'getBillingAccount' }],
  },
  {
    name: 'get_campaigns',
    title: 'Read campaigns and their results',
    description: "Lists outbound call campaigns, or shows one campaign's results.",
    kind: 'read',
    actions: ['listCampaigns', 'getCampaignResults'],
    defaults: [{ action: 'listCampaigns' }],
  },
  {
    name: 'read_inbox',
    title: 'Read the inbox, texts and email',
    description:
      "Reads the unified inbox: conversations from calls, voicemail, chats, texts and email (filter by status, assignee, channel, label, contact or needs_action), one conversation with its items, the labels, and the teammates a conversation can be assigned to (listInboxTeammates). Every text and email is in the inbox; for an email, take an item's source_id: getEmailMessageBody reads its full text, getEmailMessage names its attachments, and getEmailAttachmentFile gets a 5-minute link to one. Without steps it lists the open conversations.",
    kind: 'read',
    actions: [
      'listInboxConversations',
      'getInboxConversation',
      'listInboxLabels',
      'listInboxTeammates',
      'getEmailMessage',
      'getEmailMessageBody',
      'getEmailAttachmentFile',
    ],
    defaults: [{ action: 'listInboxConversations' }],
    outsideWords: true,
  },
  // Changing
  {
    name: 'work_inbox',
    title: 'Sort the inbox',
    description:
      'Marks an inbox conversation done, open, spam or trash, snoozes it, assigns it, adds a note for the team, marks it read, or adds and removes labels. Also creates and renames labels. Marking a conversation done marks its waiting messages handled.',
    kind: 'write',
    actions: [
      'patchInboxConversation',
      'createInboxNote',
      'markInboxConversationRead',
      'addInboxConversationLabel',
      'removeInboxConversationLabel',
      'createInboxLabel',
      'patchInboxLabel',
    ],
  },
  {
    name: 'reply_in_inbox',
    title: 'Reply to a conversation in the inbox',
    description:
      "Sends the contact a reply from the team on the conversation's own channel: a text, an email or a chat message. The contact gets it and it can't be taken back, so it asks for confirmation.",
    kind: 'write',
    actions: ['createInboxReply'],
  },
  {
    name: 'update_calls_and_messages',
    title: 'Mark messages and archive calls',
    description: 'Marks a message as handled or new again, or archives a call.',
    kind: 'write',
    actions: ['patchMessage', 'archiveCall'],
  },
  {
    name: 'save_appointment',
    title: 'Book or change an appointment',
    description:
      'Books an appointment, or changes, confirms or cancels one (status). Confirm the person, the time and the time zone with the user first.',
    kind: 'write',
    actions: ['createAppointment', 'patchAppointment'],
  },
  {
    name: 'save_business_facts',
    title: 'Change hours, closures, services and FAQs',
    description:
      'Changes what the agent tells callers from the next call on. putHours replaces the whole week, so read the hours first and send every period; it asks for confirmation.',
    kind: 'write',
    actions: ['putHours', 'createClosure', 'patchClosure', 'createService', 'patchService', 'createFaq', 'patchFaq'],
  },
  {
    name: 'save_staff_schedule',
    title: 'Change staff and when they can be booked',
    description: 'Adds or renames staff, and adds or changes the weekly rules that say when they can be booked.',
    kind: 'write',
    actions: ['createStaff', 'patchStaff', 'createAvailabilityRule', 'patchAvailabilityRule'],
  },
  {
    name: 'save_contact',
    title: 'Change contacts',
    description:
      "Adds or changes a contact, blocks or unblocks one, or removes a contact's PIN. A PIN is set only in the Voice UI.",
    kind: 'write',
    actions: ['createContact', 'patchContact', 'blockContact', 'unblockContact', 'deleteContactPin'],
  },
  {
    name: 'save_consent',
    title: 'Record consent and do-not-call',
    description:
      "Records a consent a contact really gave or withdrew, or adds or removes a number on the do-not-call list. Never record a consent the user hasn't confirmed.",
    kind: 'write',
    actions: ['createConsent', 'addDoNotCall', 'removeDoNotCall'],
  },
  {
    name: 'save_agent',
    title: 'Create or change an agent',
    description:
      'Creates an agent or changes its name, voices, languages, greeting, instructions or transfer targets, or the phone numbers it answers (patchNumber), from the next call on. A field you send replaces the old one whole, so read the agent first and send all of a list or text you change.',
    kind: 'write',
    actions: ['createAgent', 'patchAgent', 'patchNumber'],
  },
  {
    name: 'update_settings',
    title: "Change the organization's settings",
    description:
      'Changes the time zone, language, outbound call hours and limits, the backup number, the safety net, and how long recordings and transcripts are kept.',
    kind: 'write',
    actions: ['patchOrg'],
  },
  {
    name: 'add_document',
    title: 'Add a knowledge document',
    description:
      'Teaches the agent something new. addTextDocument saves text you send as a document in one step. For a PDF or DOCX file, createUpload gives an address to PUT the file to, then completeUpload and createKnowledgeDocument. A document can be searched once its status is ready.',
    kind: 'write',
    actions: [
      ADD_TEXT_DOCUMENT,
      'createUpload',
      'completeUpload',
      'createKnowledgeDocument',
      'reprocessKnowledgeDocument',
    ],
  },
  {
    name: 'reply_to_chat',
    title: 'Answer a visitor in a chat',
    description:
      "Sends a visitor a reply from the team, or sets who answers the chat, the team or the agent. The visitor sees a reply at once, and it can't be taken back.",
    kind: 'write',
    actions: ['replyToChatConversation', 'patchChatConversation'],
  },
  {
    name: 'save_chat_setup',
    title: "Change the chat's setup",
    description:
      'Creates or changes a chat window for a website, or moves a messaging app to another one. Connecting a messaging app needs its key, so that is done in the Voice UI.',
    kind: 'write',
    actions: ['createChatWidget', 'patchChatWidget', 'patchChatChannel'],
  },
  {
    name: 'save_qr_code',
    title: 'Create or change a QR code',
    description:
      'Creates a QR code that opens a website or the public business page, changes where one leads, how it is printed or whether it works, or sets the public business page (patchQrSettings). A change also reaches codes that are printed already.',
    kind: 'write',
    actions: ['createQrCode', 'patchQrCode', 'patchQrSettings'],
  },
  {
    name: 'schedule_call',
    title: 'Plan or cancel an outbound call',
    description:
      "Plans a phone call from the agent to a contact, which costs money and rings a real person, or cancels one that hasn't started. It is refused when the rules or the contact's consent don't allow the call. Planning asks for confirmation.",
    kind: 'write',
    actions: ['createCallTask', 'cancelCallTask'],
  },
  {
    name: 'buy_number',
    title: 'Buy a phone number',
    description:
      'Buys a phone number from find_numbers and gives it to an agent. It costs money every month and asks for confirmation.',
    kind: 'write',
    actions: ['buyNumber'],
  },
  {
    name: 'update_connections',
    title: 'Change webhooks and check vendor keys',
    description:
      'Changes a webhook, sends a delivery again, or checks that a vendor key works. Keys and new webhooks are entered in the Voice UI, because both involve a secret.',
    kind: 'write',
    actions: ['patchWebhook', 'replayWebhookDelivery', 'verifyCredential'],
  },
  {
    name: 'manage_campaign',
    title: 'Create and run a campaign',
    description:
      'Creates a campaign of outbound calls, adds contacts, and starts, pauses or cancels it. Starting one calls real people and asks for confirmation.',
    kind: 'write',
    actions: ['createCampaign', 'addCampaignContacts', 'startCampaign', 'pauseCampaign', 'cancelCampaign'],
  },
  {
    name: 'get_payment_link',
    title: 'Get a link to pay',
    description:
      'Gives a link to buy a plan or a pack of AI credits (checkout), or to manage cards and invoices (openBillingPortal). Nothing is bought until the person pays on the linked page, the only place payment details are entered.',
    kind: 'write',
    actions: ['checkout', 'openBillingPortal'],
  },
  {
    name: 'delete_record',
    title: 'Delete something for good',
    description:
      'Deletes one thing for good: an appointment, staff member, contact, service, document, agent, call, chat, webhook, vendor key, phone number, inbox label or QR code. It always shows what would be deleted first and asks for confirmation.',
    kind: 'delete',
    actions: [
      'deleteAppointment',
      'deleteStaff',
      'deleteAvailabilityRule',
      'deleteContact',
      'deleteClosure',
      'deleteService',
      'deleteFaq',
      'deleteKnowledgeDocument',
      'deleteAgent',
      'deleteCall',
      'deleteChatConversation',
      'deleteChatWidget',
      'deleteChatChannel',
      'deleteWebhook',
      'releaseNumber',
      'deleteCredential',
      'deleteInboxLabel',
      'deleteQrCode',
    ],
  },
];

const OPERATOR_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'get_platform_health',
    title: 'Platform health',
    description:
      'Start here for the state of the whole platform: its parts, service levels, probes, which vendor serves each dependency, and the search index. Without steps it reads them all.',
    kind: 'read',
    actions: ['getOpsHealth', 'getOpsSlos', 'getOpsProbes', 'listVendors', 'getSearchIndex'],
    defaults: [
      { action: 'getOpsHealth' },
      { action: 'getOpsSlos' },
      { action: 'getOpsProbes' },
      { action: 'listVendors' },
      { action: 'getSearchIndex' },
    ],
  },
  {
    name: 'list_customers',
    title: 'List customers',
    description:
      'Lists the organizations that use Voice, or reads one, its chat allowance, billing accounts with their AI credits, gifts of credits (listCreditGifts, status: waiting, for a second operator to approve), purchases (listOpsBillingOrders, status: review, for an operator to settle), invoices with refunds and disputes, or whose a printed QR code is (getOpsQrCode).',
    kind: 'read',
    actions: [
      'listOpsOrgs',
      'getOpsOrg',
      'getOpsChatOrg',
      'listOpsBillingAccounts',
      'getOpsBillingAccount',
      'listCreditGifts',
      'listOpsBillingOrders',
      'listOpsInvoices',
      'getOpsQrCode',
    ],
    defaults: [{ action: 'listOpsOrgs' }],
  },
  {
    name: 'search_all_calls',
    title: 'List calls of every customer',
    description:
      'Lists calls across organizations by status and route, such as the live ones. It holds no transcripts.',
    kind: 'read',
    actions: ['listOpsCalls'],
    defaults: [{ action: 'listOpsCalls' }],
  },
  {
    name: 'get_platform_activity',
    title: 'Jobs, audit log, keys and drills',
    description:
      "Lists background jobs (failed ones need attention), events a part of Voice gave up on, the operators' audit log, customers' vendor keys that need a check, do-not-call list checks, or one drill's result. Without steps it lists failed jobs.",
    kind: 'read',
    actions: ['listJobs', 'listDeadLetters', 'listOpsAudit', 'listOpsCredentials', 'listDnclScrubs', 'getDrill'],
    defaults: [{ action: 'listJobs', status: 'failed' }],
  },
  {
    name: 'get_platform_costs',
    title: 'Costs, margins and limits',
    description:
      'Shows usage and vendor costs, margins, the price catalog, the payment provider, the nightly billing check, and the AI reply limits of the text chat.',
    kind: 'read',
    actions: [
      'getOpsUsage',
      'getMargins',
      'getOpsCatalog',
      'getBillingProvider',
      'getBillingChecks',
      'getOpsChatSettings',
    ],
    defaults: [{ action: 'getOpsUsage' }],
  },
  {
    name: 'list_promo_codes',
    title: 'List promo campaigns and codes',
    description:
      'Lists the promo campaigns with what they give and how often they were used, the codes of one, or the organizations that used them.',
    kind: 'read',
    actions: ['listPromoCampaigns', 'listPromoCodes', 'listPromoRedemptions'],
    defaults: [{ action: 'listPromoCampaigns' }],
  },
  {
    name: 'save_promo_code',
    title: 'Make or stop promo codes',
    description:
      'Starts a promo campaign, stops one or changes its end and number of uses, adds codes to it, or switches a code off. A campaign gives nothing before it has a code. Starting one, adding codes and switching one off ask for confirmation.',
    kind: 'delete',
    actions: ['createPromoCampaign', 'patchPromoCampaign', 'createPromoCodes', 'disablePromoCode'],
  },
  {
    name: 'save_customer',
    title: 'Set up or change a customer',
    description:
      'Turns Voice on for an organization, changes its outbound permission, allowances, chat replies or managed plan, or gives it a trial or AI credits. A large gift waits until another operator approves it. Giving and approving ask for confirmation.',
    kind: 'write',
    actions: [
      'enableOpsOrg',
      'patchOpsOrg',
      'putOpsChatOrg',
      'putManagedAccount',
      'startOpsTrial',
      'addCredits',
      'approveCreditGift',
      'declineCreditGift',
    ],
  },
  {
    name: 'restrict_customer',
    title: 'Suspend a customer or block a QR code',
    description:
      'Suspends an organization, which stops its calls, resumes it, ends its managed plan, or blocks one printed QR code that leads to a harmful page (patchOpsQrCode). Suspending, ending and blocking ask for confirmation.',
    kind: 'delete',
    actions: ['suspendOpsOrg', 'resumeOpsOrg', 'deleteManagedAccount', 'patchOpsQrCode'],
  },
  {
    name: 'settle_payment',
    title: 'Refund a payment or end a paid plan',
    description:
      "Pays an invoice back in whole or in part, settles a payment that didn't fit its order, ends a customer's paid plan now, or accepts a finding of the nightly billing check. Look it up first with list_customers. Each asks for confirmation; money paid back doesn't come again.",
    kind: 'delete',
    actions: ['refundOpsInvoice', 'resolveOpsBillingOrder', 'endOpsPlan', 'acceptBillingFinding'],
  },
  {
    name: 'switch_vendor',
    title: 'Switch a vendor',
    description:
      'Prepares another vendor for a dependency, moves all its traffic there, or switches back. It affects every customer and asks for confirmation. After `payments` switched, it can email the subscribers of the old provider to enter their card at the new one.',
    kind: 'delete',
    actions: ['prepareVendor', 'failoverVendor', 'switchBackVendor', 'leaveBillingProvider', 'stayAtBillingProvider'],
  },
  {
    name: 'manage_job',
    title: 'Retry or cancel a job',
    description:
      'Runs a failed background job again, or cancels one. Also gives an event that a part of Voice gave up on to it once more, or gives up on it for good.',
    kind: 'write',
    actions: ['retryJob', 'cancelJob', 'replayDeadLetter', 'discardDeadLetter'],
  },
  {
    name: 'hang_up_call',
    title: 'Hang up a live call',
    description: "Ends a customer's live call at once. It asks for confirmation.",
    kind: 'delete',
    actions: ['hangUpOpsCall'],
  },
  {
    name: 'run_check',
    title: 'Run a test or a drill',
    description:
      "Places a test call over an outbound route, starts a failure drill, checks a customer's vendor key again, rebuilds an organization's search index, refreshes the national do-not-call list, or runs the nightly billing check. A test call and a drill ask for confirmation.",
    kind: 'write',
    actions: [
      'testOutboundRoute',
      'startDrill',
      'recheckOpsCredential',
      'resyncSearchIndex',
      'refreshDncl',
      'runBillingChecks',
    ],
  },
  {
    name: 'update_platform_settings',
    title: 'Change chat limits and the price catalog',
    description:
      'Changes the AI reply limits of the text chat, or plans, applies or verifies the price catalog. Applying it asks for confirmation.',
    kind: 'write',
    actions: ['patchOpsChatSettings', 'planCatalog', 'applyCatalog', 'verifyCatalog'],
  },
];

export const CONNECTOR_TOOLS: Readonly<Record<ConnectorKind, readonly ToolDefinition[]>> = {
  organization: ORGANIZATION_TOOLS,
  operator: OPERATOR_TOOLS,
};

/**
 * What only the Voice UI does, because a secret is entered or shown (Yuri, 26 December 2026: "Do keep
 * secrets as part of the UI"). A secret typed into a chat stays in its history. `page` is the UI's path.
 */
export const UI_ONLY: Readonly<Record<string, { what: string; page: string }>> = {
  putOpenAiCredential: { what: "the organization's own OpenAI key", page: '/app/voice/credentials' },
  putTwilioCredential: { what: "the organization's own Twilio key", page: '/app/voice/credentials' },
  createChatChannel: { what: 'connecting a messaging app, with its key', page: '/app/voice/chat-channels' },
  createWebhook: { what: 'adding a webhook, whose signing secret is shown once', page: '/app/voice/webhooks' },
  putContactPin: { what: "a contact's PIN", page: '/app/voice/contacts' },
  previewPlanChange: { what: 'what moving to another plan would cost', page: '/app/voice/billing' },
  changePlan: { what: 'moving to another plan', page: '/app/voice/billing' },
  previewExtraNumbers: { what: 'what extra phone numbers would cost', page: '/app/voice/billing' },
  putExtraNumbers: { what: 'buying room for extra phone numbers', page: '/app/voice/billing' },
  getBillingOrder: { what: 'what became of a purchase', page: '/app/voice/billing' },
  cancelPlan: { what: 'cancelling the plan', page: '/app/voice/billing' },
  startTrial: { what: "starting the business's one free trial", page: '/app/voice/billing' },
  checkPromoCode: { what: 'what a promo code gives', page: '/app/voice/billing' },
  redeemPromoCode: { what: 'using a promo code', page: '/app/voice/billing' },
  putAutoTopUp: { what: 'automatic top-up', page: '/app/voice/billing' },
};

/** Fields that hold a secret, on operations a tool runs: never offered, and refused when sent. */
export const HIDDEN_FIELDS: Readonly<Record<string, readonly string[]>> = {
  patchChatChannel: ['key'],
};

/** Operations no tool runs, and why. */
export const NOT_FOR_TOOLS: Readonly<Record<string, string>> = {
  getOpenApiDocument: "the API's own description, which the tools are made from",
  streamEvents: 'a stream that stays open, which a tool call can not; the lists show the same',
  streamOpsEvents: 'a stream that stays open, which a tool call can not; the lists show the same',
  listEmailMailboxes:
    "email mailboxes are set up in the Voice UI (/app/voice/email): a mailbox's inbound address holds a secret token",
  getEmailMailbox: 'set up in the Voice UI (/app/voice/email), because the inbound address holds a secret token',
  createEmailMailbox: 'set up in the Voice UI (/app/voice/email), because the inbound address holds a secret token',
  patchEmailMailbox: 'set up in the Voice UI (/app/voice/email)',
  deleteEmailMailbox: 'set up in the Voice UI (/app/voice/email)',
  listInboxViews: "saved views keep the Voice UI's inbox lists; read_inbox takes the same filters directly",
  createInboxView: "saved views keep the Voice UI's inbox lists (/app/voice/inbox)",
  patchInboxView: "saved views keep the Voice UI's inbox lists (/app/voice/inbox)",
  deleteInboxView: "saved views keep the Voice UI's inbox lists (/app/voice/inbox)",
  listSmsThreads: 'every text thread is an inbox conversation, which read_inbox lists',
  listSmsThreadMessages: 'every text is an item of its inbox conversation, which read_inbox reads',
  listEmailThreads: 'every email thread is an inbox conversation, which read_inbox lists',
  listEmailThreadMessages: 'every email is an item of its inbox conversation, which read_inbox reads',
  createCodeMessage: 'a system outside Voice sends its own one-time codes; a code must not pass through a chat',
  listCodeMessages: 'the system that asked for the codes follows them',
  getCodeMessage: 'the system that asked for the code follows it',
  putEnrolment: "another DevResponse product's own server opens a business's account once it has verified it",
  getEnrolment: 'the product that opened the account reads it',
  deleteEnrolment: 'the product that opened the account says that the business is gone',
  createProductHold: "another DevResponse product's own server charges its AI work to a business it verified",
  settleProductHold: 'the product that held the credits says what its work took',
  releaseProductHold: 'the product that held the credits gives them back',
};

/** Operations besides every DELETE that show a preview and run only when confirmed. */
export const CONFIRMED_OPERATIONS: ReadonlySet<string> = new Set([
  'putHours',
  'buyNumber',
  'createCallTask',
  'startCampaign',
  'cancelCampaign',
  'startOpsTrial',
  'addCredits',
  'approveCreditGift',
  'createPromoCampaign',
  'createPromoCodes',
  'refundOpsInvoice',
  'resolveOpsBillingOrder',
  'endOpsPlan',
  'acceptBillingFinding',
  'suspendOpsOrg',
  'failoverVendor',
  'switchBackVendor',
  'leaveBillingProvider',
  'hangUpOpsCall',
  'testOutboundRoute',
  'startDrill',
  'applyCatalog',
  'createInboxReply',
  // Both move codes that are on paper already.
  'patchQrCode',
  'patchQrSettings',
  'patchOpsQrCode',
]);
