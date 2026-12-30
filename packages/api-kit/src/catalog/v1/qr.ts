// 22.3: the organization's QR codes, where they lead, how they are printed and how often they are scanned.

import {
  QR_LIMITS,
  QrLanguageSchema,
  QrMarkSchema,
  QrSizeSchema,
  QrTargetSchema,
  QrTargetUrlSchema,
  QrTemplateSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, Stamps, Timestamp, text } from '../shared.ts';

const tags = ['QR codes'];

/** Words as Postgres can store them: without the NUL character, which would be a 500. */
const storable = (max: number) => text(max).refine((words) => !words.includes('\0'), 'text without the NUL character');

const Name = storable(QR_LIMITS.NAME_MAX_CHARS);
const Message = storable(QR_LIMITS.MESSAGE_MAX_CHARS)
  .refine((words) => words.trim() !== '', 'some words, or null')
  .nullable()
  .meta({
    description: "The sign's headline, which may have line breaks. Null: the sign's own words in its language.",
  });
const Template = QrTemplateSchema.meta({
  description: 'Yellow, white (uses less toner) or black.',
});
const Size = QrSizeSchema.meta({ description: '1, 2, 4 or 8 signs to a sheet of A4 paper.' });
const Mark = QrMarkSchema.meta({ description: "In the middle of the code: the product's name, or nothing." });

export const QrSignSchema = z
  .object({ template: Template, size: Size, mark: Mark, message: Message, language: QrLanguageSchema })
  .meta({ id: 'QrSign' });

const Target = QrTargetSchema.meta({
  description: "`url` leads to `target_url`; `profile` to the organization's public business page (getQrSettings).",
});
const TargetUrl = QrTargetUrlSchema.nullable().meta({
  description: 'Any website. Needed while `target` is `url`.',
});

export const QrCodeSchema = z
  .object({
    id: Id,
    name: z.string().meta({ description: 'Shown to staff.' }),
    scan_url: z.url().meta({ description: 'What the printed code holds. It never changes.' }),
    target: Target,
    target_url: z.string().nullable(),
    opens_url: z.string().nullable().meta({
      description:
        'Where a scan leads now. Null when it leads nowhere: the code is off or blocked, or it has no public business page to open.',
    }),
    enabled: z.boolean(),
    blocked: z.boolean().meta({
      description:
        'DevResponse stopped this code, for example because it led to a harmful page. Only DevResponse can lift it.',
    }),
    sign: QrSignSchema.meta({ description: 'How it is printed.' }),
    scans: z
      .object({
        total: z.int().min(0),
        last_30_days: z.int().min(0).meta({ description: "Today included, in the organization's time zone." }),
        last_at: Timestamp.nullable(),
      })
      .meta({ id: 'QrScans' }),
    ...Stamps,
  })
  .meta({ id: 'QrCode' });

export const QrCodeCreateSchema = z
  .object({
    name: Name,
    target: Target,
    target_url: TargetUrl.default(null),
    enabled: z.boolean().default(true),
    sign: z
      .object({
        template: Template.default('signal'),
        size: Size.default('a4'),
        mark: Mark.default('name'),
        message: Message.default(null),
        language: QrLanguageSchema.default('en'),
      })
      .default({ template: 'signal', size: 'a4', mark: 'name', message: null, language: 'en' }),
  })
  .meta({ id: 'QrCodeCreate' });

export const QrCodePatchSchema = z
  .object({
    name: Name.optional(),
    target: Target.optional(),
    target_url: TargetUrl.optional(),
    enabled: z.boolean().optional(),
    sign: QrSignSchema.partial().optional().meta({ description: 'Only the fields to change.' }),
  })
  .meta({ id: 'QrCodePatch' });

const ProfileUrl = QrTargetUrlSchema.nullable().meta({
  description:
    "The organization's public business page, such as its page on AlloPages. Every code whose `target` is `profile` leads there, or nowhere while this is null.",
});

export const QrSettingsSchema = z.object({ profile_url: z.string().nullable() }).meta({ id: 'QrSettings' });
export const QrSettingsPatchSchema = z.object({ profile_url: ProfileUrl.optional() }).meta({ id: 'QrSettingsPatch' });

export const listQrCodes = defineRoute(
  { group: 'qr' },
  {
    method: 'get',
    path: '/v1/qr/codes',
    operationId: 'listQrCodes',
    tags,
    summary: 'QR codes',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(QrCodeSchema, 'QrCode'), 'A page of codes, the newest first.') },
  },
);

export const createQrCode = defineRoute(
  { group: 'qr' },
  {
    method: 'post',
    path: '/v1/qr/codes',
    operationId: 'createQrCode',
    tags,
    summary: 'Create a QR code',
    description: `Answers 409 when the organization has ${QR_LIMITS.CODES_MAX} codes.`,
    request: { body: { content: { 'application/json': { schema: QrCodeCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(QrCodeSchema, 'The new code.') },
  },
);

export const getQrCode = defineRoute(
  { group: 'qr' },
  {
    method: 'get',
    path: '/v1/qr/codes/{id}',
    operationId: 'getQrCode',
    tags,
    summary: 'One QR code',
    request: { params: IdParams },
    responses: { 200: jsonResponse(QrCodeSchema, 'The code.') },
  },
);

export const patchQrCode = defineRoute(
  { group: 'qr', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/qr/codes/{id}',
    operationId: 'patchQrCode',
    tags,
    summary: 'Change a QR code',
    description: 'Codes that are printed already keep working: the next scan leads to the new place.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: QrCodePatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(QrCodeSchema, 'The code as changed.') },
  },
);

export const deleteQrCode = defineRoute(
  { group: 'qr', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/qr/codes/{id}',
    operationId: 'deleteQrCode',
    tags,
    summary: 'Delete a QR code',
    description: 'Every printed copy stops working for good. To stop it for a while, set `enabled` to false instead.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

export const getQrSettings = defineRoute(
  { group: 'qr' },
  {
    method: 'get',
    path: '/v1/qr/settings',
    operationId: 'getQrSettings',
    tags,
    summary: 'The public business page that QR codes open',
    responses: { 200: jsonResponse(QrSettingsSchema, 'The settings.') },
  },
);

export const patchQrSettings = defineRoute(
  { group: 'qr', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/qr/settings',
    operationId: 'patchQrSettings',
    tags,
    summary: 'Change the public business page that QR codes open',
    request: { body: { content: { 'application/json': { schema: QrSettingsPatchSchema } }, required: true } },
    responses: { 200: jsonResponse(QrSettingsSchema, 'The settings as changed.') },
  },
);

export const QR_ROUTES = [
  listQrCodes,
  createQrCode,
  getQrCode,
  patchQrCode,
  deleteQrCode,
  getQrSettings,
  patchQrSettings,
] as const;
