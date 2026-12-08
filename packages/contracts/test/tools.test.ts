import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import { FIND_OPENINGS_MAX_SLOTS, SEARCH_KNOWLEDGE_MAX_TOKENS } from '../src/constants.ts';
import {
  BookAppointmentOutputSchema,
  ChangeAppointmentInputSchema,
  ChangeAppointmentOutputSchema,
  ConsentPurposeSchema,
  FindMyAppointmentInputSchema,
  FindMyAppointmentOutputSchema,
  FindOpeningsInputSchema,
  FindOpeningsOutputSchema,
  GetOrgHoursOutputSchema,
  GetServicesOutputSchema,
  knowledgeTokens,
  OutboundPurposeSchema,
  RecordPreferenceInputSchema,
  SearchKnowledgeOutputSchema,
  TakeMessageInputSchema,
  TakeMessageOutputSchema,
  TOOL_NAMES,
  TOOLS,
  ToolClosureSchema,
  ToolErrorSchema,
  type ToolName,
  ToolOpeningIntervalSchema,
  type ToolPassage,
  ToolPassageSchema,
  ToolSlotSchema,
  VERIFY_CALLER_METHODS,
  VerifyCallerInputSchema,
  VerifyCallerOutputSchema,
} from '../src/tools.ts';

type JsonSchemaObject = {
  type?: string;
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, { description?: string }>;
};

function inputJsonSchema(name: ToolName): JsonSchemaObject {
  return z.toJSONSchema(TOOLS[name].input, { io: 'input' }) as JsonSchemaObject;
}

function outputJsonSchema(name: ToolName): JsonSchemaObject {
  return z.toJSONSchema(TOOLS[name].output) as JsonSchemaObject;
}

const slot = {
  id: 'slot_1',
  date: '2026-12-10',
  weekday: 'thu',
  start_time: '09:00',
  end_time: '09:30',
  staff_name: null,
};

describe('the tool catalog (10.3)', () => {
  it('has the 14 tools of 10.3, in its order', () => {
    expect(TOOL_NAMES).toEqual([
      'getOrgHours',
      'getServices',
      'searchKnowledge',
      'takeMessage',
      'findOpenings',
      'bookAppointment',
      'findMyAppointment',
      'verifyCaller',
      'changeAppointment',
      'recordPreference',
      'noteUnansweredQuestion',
      'transferCall',
      'endCall',
      'setTaskOutcome',
    ]);
  });

  it("offers each tool inbound and outbound as 10.3's table says", () => {
    const table = Object.fromEntries(TOOL_NAMES.map((name) => [name, [TOOLS[name].inbound, TOOLS[name].outbound]]));
    expect(table).toEqual({
      getOrgHours: ['yes', 'yes'],
      getServices: ['yes', 'yes'],
      searchKnowledge: ['yes', 'yes'],
      takeMessage: ['yes', 'yes'],
      findOpenings: ['yes', 'reschedule_tasks'],
      bookAppointment: ['yes', 'no'],
      findMyAppointment: ['yes', 'subject_only'],
      verifyCaller: ['yes', 'yes'],
      changeAppointment: ['after_verification', 'subject_only'],
      recordPreference: ['yes', 'yes'],
      noteUnansweredQuestion: ['yes', 'yes'],
      transferCall: ['yes', 'if_allowed'],
      endCall: ['yes', 'yes'],
      setTaskOutcome: ['no', 'yes'],
    });
  });

  it("needs a confirmed identity outbound for the call's subject, and for the organization's hours, services and knowledge (OUT-6, 11.3; QUESTIONS.md Q21)", () => {
    const gated = TOOL_NAMES.filter((name) => TOOLS[name].outboundNeedsIdentity);
    expect(gated).toEqual([
      'getOrgHours',
      'getServices',
      'searchKnowledge',
      'findOpenings',
      'findMyAppointment',
      'changeAppointment',
    ]);
  });

  it('accepts only pin and text_code inbound, and only confirm_subject outbound (IN-5, 11.3)', () => {
    expect(VERIFY_CALLER_METHODS.inbound).toEqual(['pin', 'text_code']);
    expect(VERIFY_CALLER_METHODS.outbound).toEqual(['confirm_subject']);
  });

  it('describes its limits with the numbers in constants.ts (10.3, 7.6)', () => {
    expect(TOOLS.findOpenings.description).toContain(String(FIND_OPENINGS_MAX_SLOTS));
    expect(TOOLS.searchKnowledge.description).toContain(String(SEARCH_KNOWLEDGE_MAX_TOKENS));
  });
});

describe('what the model reads (10.2, 10.3)', () => {
  for (const name of TOOL_NAMES) {
    it(`${name}: the input is a closed JSON object, as an MCP inputSchema must be`, () => {
      const schema = inputJsonSchema(name);
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
    });

    it(`${name}: every input and output field has a description for the model`, () => {
      for (const schema of [inputJsonSchema(name), outputJsonSchema(name)]) {
        for (const [field, property] of Object.entries(schema.properties ?? {})) {
          expect([field, typeof property.description]).toEqual([field, 'string']);
        }
      }
    });

    it(`${name}: has a description for the model`, () => {
      expect(TOOLS[name].description.length).toBeGreaterThan(20);
    });
  }

  it('says "stop calling me" in the purpose description (L-2, 11.3)', () => {
    const schema = z.toJSONSchema(RecordPreferenceInputSchema, { io: 'input' }) as JsonSchemaObject;
    expect(schema.properties?.purpose?.description).toContain('stop calling me');
  });

  it('tells the model searchKnowledge searches every kind of passage it returns: documents, FAQs and services (7.6; 10.6 IndexedChunk)', () => {
    const said: { readonly [K in ToolPassage['kind']]: string } = {
      document: 'documents',
      faq: 'FAQs',
      service: 'services',
    };
    for (const kind of ToolPassageSchema.shape.kind.options) {
      expect([kind, TOOLS.searchKnowledge.description.includes(said[kind])]).toEqual([kind, true]);
    }
  });
});

describe('tool inputs refuse what the design rules out', () => {
  it('verifyCaller never takes a PIN as value: it is typed on the keypad (IN-5, 10.2)', () => {
    expect(VerifyCallerInputSchema.safeParse({ method: 'pin', value: '1234' }).success).toBe(false);
    expect(VerifyCallerInputSchema.safeParse({ method: 'pin' }).success).toBe(true);
  });

  it('verifyCaller names the appointment whose owner it verifies (Q21)', () => {
    const input = { method: 'text_code', appointment_id: 'apt_1' };
    expect(VerifyCallerInputSchema.parse(input)).toEqual(input);
  });

  it('recordPreference refuses a blanket grant: any is for withdrawals only (L-1, L-6)', () => {
    const base = { channel: 'voice', purpose: 'any', wording: 'Q: Shall we stop calling? A: Yes, stop calling me.' };
    expect(RecordPreferenceInputSchema.safeParse({ ...base, status: 'granted' }).success).toBe(false);
    expect(RecordPreferenceInputSchema.safeParse({ ...base, status: 'withdrawn' }).success).toBe(true);
  });

  it('recordPreference needs the wording as proof (L-1)', () => {
    const input = { channel: 'sms', purpose: 'reminder', status: 'granted' };
    expect(RecordPreferenceInputSchema.safeParse(input).success).toBe(false);
  });

  it('changeAppointment takes a slot exactly when it reschedules (10.3)', () => {
    const base = { appointment_id: 'apt_1', mode: 'book' };
    expect(ChangeAppointmentInputSchema.safeParse({ ...base, action: 'reschedule' }).success).toBe(false);
    expect(ChangeAppointmentInputSchema.safeParse({ ...base, action: 'cancel', slot: 'slot_1' }).success).toBe(false);
    expect(ChangeAppointmentInputSchema.safeParse({ ...base, action: 'reschedule', slot: 'slot_1' }).success).toBe(
      true,
    );
    expect(ChangeAppointmentInputSchema.safeParse({ ...base, action: 'confirm' }).success).toBe(true);
  });

  it('findOpenings refuses a date_to before date_from (10.3)', () => {
    const input = { service: 'Haircut', date_from: '2026-12-10', date_to: '2026-12-09' };
    expect(FindOpeningsInputSchema.safeParse(input).success).toBe(false);
    expect(FindOpeningsInputSchema.safeParse({ ...input, date_to: '2026-12-10' }).success).toBe(true);
    expect(FindOpeningsInputSchema.safeParse({ service: 'Haircut', date_from: '2026-12-10' }).success).toBe(true);
  });

  it('findMyAppointment takes name and date together, or neither (10.3)', () => {
    expect(FindMyAppointmentInputSchema.safeParse({}).success).toBe(true);
    expect(FindMyAppointmentInputSchema.safeParse({ name: 'Ann Lee' }).success).toBe(false);
    expect(FindMyAppointmentInputSchema.safeParse({ name: 'Ann Lee', date: '2026-12-10' }).success).toBe(true);
  });

  it('takeMessage refuses an unknown field, and a callback number that is not E.164 (10.3)', () => {
    expect(TakeMessageInputSchema.safeParse({ body: 'Call me', extra: true }).success).toBe(false);
    expect(TakeMessageInputSchema.safeParse({ body: 'Call me', callback_number: '514-555-0100' }).success).toBe(false);
    expect(TakeMessageInputSchema.safeParse({ body: 'Call me', callback_number: '+15145550100' }).success).toBe(true);
  });

  it('trims text and refuses a blank one', () => {
    expect(TakeMessageInputSchema.safeParse({ body: '   ' }).success).toBe(false);
    expect(TakeMessageInputSchema.parse({ body: '  Call me  ' }).body).toBe('Call me');
  });
});

describe('tool outputs hold together', () => {
  it('a callback task exists exactly when the callback is automatic or staff_will_call (Q18)', () => {
    const output = (callback: string, task: string | null) => ({
      message_id: 'msg_1',
      callback,
      callback_task_id: task,
    });
    expect(TakeMessageOutputSchema.safeParse(output('automatic', 'task_1')).success).toBe(true);
    expect(TakeMessageOutputSchema.safeParse(output('staff_will_call', 'task_1')).success).toBe(true);
    expect(TakeMessageOutputSchema.safeParse(output('automatic', null)).success).toBe(false);
    expect(TakeMessageOutputSchema.safeParse(output('not_possible', null)).success).toBe(true);
    expect(TakeMessageOutputSchema.safeParse(output('not_arranged', null)).success).toBe(true);
    expect(TakeMessageOutputSchema.safeParse(output('not_arranged', 'task_1')).success).toBe(false);
    expect(TakeMessageOutputSchema.safeParse(output('not_requested', 'task_1')).success).toBe(false);
  });

  it('slots are wall-clock times that end after they start; 24:00 is midnight (Q22)', () => {
    expect(ToolSlotSchema.safeParse(slot).success).toBe(true);
    expect(ToolSlotSchema.safeParse({ ...slot, start_time: '23:30', end_time: '24:00' }).success).toBe(true);
    expect(ToolSlotSchema.safeParse({ ...slot, end_time: '08:30' }).success).toBe(false);
    expect(ToolSlotSchema.safeParse({ ...slot, start_time: '2026-12-10T14:00:00Z' }).success).toBe(false);
  });

  it('a slot says the day of the week of its date', () => {
    expect(ToolSlotSchema.safeParse({ ...slot, weekday: 'fri' }).success).toBe(false);
    expect(ToolSlotSchema.safeParse({ ...slot, weekday: undefined }).success).toBe(false);
  });

  it(`findOpenings returns at most ${FIND_OPENINGS_MAX_SLOTS} slots (10.3)`, () => {
    const slots = Array.from({ length: FIND_OPENINGS_MAX_SLOTS + 1 }, (_, i) => ({ ...slot, id: `slot_${i}` }));
    expect(FindOpeningsOutputSchema.safeParse({ slots: slots.slice(0, -1) }).success).toBe(true);
    expect(FindOpeningsOutputSchema.safeParse({ slots }).success).toBe(false);
  });

  it('opening hours close after they open, and 00:00 to 00:00 is not a day (Q22)', () => {
    expect(ToolOpeningIntervalSchema.safeParse({ day: 'mon', opens: '00:00', closes: '24:00' }).success).toBe(true);
    expect(ToolOpeningIntervalSchema.safeParse({ day: 'mon', opens: '00:00', closes: '00:00' }).success).toBe(false);
    expect(ToolOpeningIntervalSchema.safeParse({ day: 'fri', opens: '17:00', closes: '02:00' }).success).toBe(false);
  });

  it('a closure ends on or after the day it starts', () => {
    const closure = { start_date: '2026-12-25', end_date: '2026-12-26', note: 'Christmas' };
    expect(ToolClosureSchema.safeParse(closure).success).toBe(true);
    expect(ToolClosureSchema.safeParse({ ...closure, end_date: '2026-12-24' }).success).toBe(false);
  });

  it('a change gives a reason exactly when it is refused (10.3)', () => {
    expect(ChangeAppointmentOutputSchema.safeParse({ result: 'refused', reason: 'Too late to cancel.' }).success).toBe(
      true,
    );
    expect(ChangeAppointmentOutputSchema.safeParse({ result: 'refused', reason: null }).success).toBe(false);
    expect(ChangeAppointmentOutputSchema.safeParse({ result: 'cancelled', reason: 'Done' }).success).toBe(false);
  });

  it('getOrgHours gives the time zone, today and now (Q22)', () => {
    const hours = {
      time_zone: 'America/Toronto',
      today: '2026-12-04',
      today_weekday: 'fri',
      now: '14:05',
      open_now: true,
      weekly: [{ day: 'fri', opens: '09:00', closes: '17:00' }],
      closures: [],
    };
    expect(GetOrgHoursOutputSchema.safeParse(hours).success).toBe(true);
    expect(GetOrgHoursOutputSchema.safeParse({ ...hours, time_zone: '-05:00' }).success).toBe(false);
    expect(GetOrgHoursOutputSchema.safeParse({ ...hours, today: undefined }).success).toBe(false);
    expect(GetOrgHoursOutputSchema.safeParse({ ...hours, today_weekday: 'sat' }).success).toBe(false);
  });

  it('services carry their booking policy and a non-negative price in minor units (Q22)', () => {
    const service = {
      id: 'svc_1',
      name: 'Haircut',
      description: null,
      duration_minutes: 30,
      price: { amount_minor: 4000, currency: 'CAD' },
      price_note: null,
      booking: 'request',
    };
    expect(GetServicesOutputSchema.safeParse({ services: [service] }).success).toBe(true);
    expect(
      GetServicesOutputSchema.safeParse({ services: [{ ...service, price: { amount_minor: -1, currency: 'CAD' } }] })
        .success,
    ).toBe(false);
    expect(GetServicesOutputSchema.safeParse({ services: [{ ...service, bookable: true }] }).success).toBe(false);
  });

  it('the other outputs parse a typical answer', () => {
    expect(
      SearchKnowledgeOutputSchema.safeParse({
        passages: [{ text: 'We are open Saturdays.', kind: 'faq', document_id: null }],
      }).success,
    ).toBe(true);
    expect(BookAppointmentOutputSchema.safeParse({ appointment_id: 'apt_1', status: 'requested' }).success).toBe(true);
    expect(
      FindMyAppointmentOutputSchema.safeParse({
        appointments: [
          {
            id: 'apt_1',
            service: 'Haircut',
            date: '2026-12-10',
            weekday: 'thu',
            time: '09:00',
            name_masked: 'Ada Lovelace',
            status: 'booked',
          },
        ],
      }).success,
    ).toBe(true);
    expect(VerifyCallerOutputSchema.safeParse({ status: 'code_sent', attempts_left: 2 }).success).toBe(true);
    expect(ToolErrorSchema.safeParse({ error: { code: 'not_verified', message: 'Verify first.' } }).success).toBe(true);
  });
});

describe('searchKnowledge passages (7.6)', () => {
  const faq = (text: string) => ({ text, kind: 'faq', document_id: null });

  it('counts tokens by code points and words, whichever is more', () => {
    expect(knowledgeTokens('')).toBe(0);
    expect(knowledgeTokens('one two three')).toBe(4);
    expect(knowledgeTokens('a b c d e f')).toBe(8);
    expect(knowledgeTokens('Supercalifragilisticexpialidocious')).toBe(9);
    // 12 code points: a count of UTF-16 units would say 6.
    expect(knowledgeTokens('\u{1F697}'.repeat(12))).toBe(3);
  });

  it(`returns at most ${SEARCH_KNOWLEDGE_MAX_TOKENS} tokens of passages in all`, () => {
    expect(SearchKnowledgeOutputSchema.safeParse({ passages: [faq('abcd'.repeat(380))] }).success).toBe(true);
    expect(SearchKnowledgeOutputSchema.safeParse({ passages: [faq('abcd'.repeat(381))] }).success).toBe(false);
    expect(
      SearchKnowledgeOutputSchema.safeParse({ passages: [faq('abcd'.repeat(190)), faq('abcd'.repeat(191))] }).success,
    ).toBe(false);
    expect(SearchKnowledgeOutputSchema.safeParse({ passages: [] }).success).toBe(true);
  });

  it('a document passage names its document; FAQs and services name none', () => {
    expect(
      ToolPassageSchema.safeParse({ text: 'Parking is free.', kind: 'document', document_id: 'doc_1' }).success,
    ).toBe(true);
    expect(ToolPassageSchema.safeParse({ text: 'Parking is free.', kind: 'document', document_id: null }).success).toBe(
      false,
    );
    expect(ToolPassageSchema.safeParse({ text: 'Parking is free.', kind: 'faq', document_id: 'doc_1' }).success).toBe(
      false,
    );
    expect(
      ToolPassageSchema.safeParse({ text: 'Haircut, 30 minutes.', kind: 'service', document_id: 'doc_1' }).success,
    ).toBe(false);
  });
});

describe('findMyAppointment before and after verification (IN-5, OUT-6)', () => {
  const masked = {
    id: 'apt_1',
    service: null,
    date: '2026-12-10',
    weekday: 'thu',
    time: null,
    name_masked: 'A. L.',
    status: 'booked',
  };

  it('hides the service and the time together until the owner is verified', () => {
    expect(FindMyAppointmentOutputSchema.safeParse({ appointments: [masked] }).success).toBe(true);
    expect(FindMyAppointmentOutputSchema.safeParse({ appointments: [{ ...masked, service: 'Haircut' }] }).success).toBe(
      false,
    );
    expect(FindMyAppointmentOutputSchema.safeParse({ appointments: [{ ...masked, time: '09:00' }] }).success).toBe(
      false,
    );
  });

  it('says the day of the week of the date', () => {
    expect(FindMyAppointmentOutputSchema.safeParse({ appointments: [{ ...masked, weekday: 'wed' }] }).success).toBe(
      false,
    );
  });
});

describe('shared vocabularies', () => {
  it('outbound purposes follow 11.1, with reschedule for 10.3', () => {
    expect(OutboundPurposeSchema.options).toEqual([
      'callback',
      'reminder',
      'confirmation',
      'follow_up',
      'reschedule',
      'survey',
      'selling',
    ]);
  });

  it('a consent purpose is an outbound purpose, or any', () => {
    expect(ConsentPurposeSchema.options).toEqual([...OutboundPurposeSchema.options, 'any']);
  });
});
