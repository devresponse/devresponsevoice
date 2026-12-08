// FakeAppointmentService and FakeCallerVerification against their own contract suites, every
// tool-backed method's answer against its tool's output schema, and the fakes' test controls
// (W1-APPT; 10.3, IN-5, OUT-6; QUESTIONS.md Q21, Q22).

import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, E164, OrgId, OrgTransaction, ServiceId } from '../src/common.ts';
import { CALLER_VERIFICATION } from '../src/constants.ts';
import { CallerPinSchema } from '../src/domains/appointments.ts';
import type { AllowanceUseCheck, AllowanceUseRefusal } from '../src/domains/billing-limits.ts';
import { isDomainError } from '../src/domains/errors.ts';
import { FakeAppointmentBook, FakeAppointmentService, FakeCallerVerification } from '../src/fakes/appointments.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import {
  type AppointmentServiceDriver,
  appointmentServiceContract,
  type CallerVerificationDriver,
  callerVerificationContract,
} from '../src/suites/appointments.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import {
  type BookAppointmentOutput,
  type ChangeAppointmentOutput,
  type FindMyAppointmentOutput,
  type FindOpeningsOutput,
  TOOLS,
  type VerifyCallerOutput,
} from '../src/tools.ts';

/** A clock a test sets by hand: Monday 7 December 2026, 09:00 in Toronto, until moved. */
class ManualClock {
  #ms = Date.parse('2026-12-07T14:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** CallerVerificationOptions.attemptsPerCall as QUESTIONS.md Q131 reads it. */
const ATTEMPTS_PER_CALL = 3;
const MINUTE_MS = 60_000;

/** Both fakes over one book and one clock, as the fake's header wires them. */
function appointmentFakes(
  options: { attemptsPerCall?: number; searchHorizonDays?: number; codes?: () => string } = {},
) {
  const clock = new ManualClock();
  const book = new FakeAppointmentBook({ now: clock.now });
  /** The numbers that opted out, as `optedOut` answers them: the organization, then the number. */
  const optedOut = new Set<string>();
  /** What `checkUse` refuses a text segment with, per organization. */
  const textRefusals = new Map<OrgId, AllowanceUseRefusal>();
  const verification = new FakeCallerVerification({
    book,
    consent: { optedOut: async (tx, phone) => optedOut.has(`${tx.orgId} ${phone}`) },
    limits: {
      checkUse: async (tx, input): Promise<AllowanceUseCheck> => {
        const reason = input.kind === 'text_segment' ? textRefusals.get(tx.orgId) : undefined;
        return reason === undefined ? { allowed: true } : { allowed: false, reason };
      },
    },
    attemptsPerCall: options.attemptsPerCall ?? ATTEMPTS_PER_CALL,
    ...(options.codes === undefined ? {} : { codes: options.codes }),
  });
  const appointments = new FakeAppointmentService({
    book,
    verification,
    ...(options.searchHorizonDays === undefined ? {} : { searchHorizonDays: options.searchHorizonDays }),
  });
  return { clock, book, verification, appointments, optedOut, textRefusals };
}

/** The fakes keep no transaction: the handle only names the organization (src/fakes/org-transaction.ts). */
function inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return work(fakeOrgTransaction(orgId));
}

/** Instances the suites created and haven't disposed of: every suite disposes of each one after its test (README). */
const undisposed = new Set<object>();

function tracked<S, D>(subject: S, driver: D): SuiteInstance<S, D> {
  const token = {};
  undisposed.add(token);
  return {
    subject,
    driver,
    dispose: () => {
      undisposed.delete(token);
    },
  };
}

afterAll(() => {
  expect(undisposed.size).toBe(0);
});

// Each fake passes its own suite -------------------------------------------------------------------

appointmentServiceContract('FakeAppointmentService', {
  create: () => {
    const { clock, book, verification, appointments } = appointmentFakes();
    const driver: AppointmentServiceDriver = {
      inTransaction,
      setNow: (at) => clock.set(at),
      setTimeZone: (orgId, timeZone) => book.setTimeZone(orgId, timeZone),
      seedService: (orgId, seed) => book.addService(orgId, seed),
      seedStaff: (orgId, seed) => book.addStaff(orgId, seed),
      seedOpenings: (orgId, seed) =>
        book.addOpenings(orgId, { service: seed.service, staff: seed.staff, date: seed.date, times: seed.slots }),
      seedContact: (orgId, seed) => book.addContact(orgId, seed),
      seedAppointment: (orgId, seed) =>
        book.addAppointment(orgId, {
          contactId: seed.contact,
          serviceId: seed.service,
          staffId: seed.staff,
          name: seed.name,
          date: seed.date,
          start: seed.start,
          end: seed.end,
          status: seed.status,
        }),
      seedOutboundTask: (orgId, seed) =>
        book.addTask(orgId, { contactId: seed.contact, subject: { kind: 'appointment', id: seed.subject } }),
      verifyOnCall: (orgId, callId, contact, method) => verification.markVerified(orgId, callId, contact, method),
      setServiceBooking: (orgId, service, booking) => book.setServiceBooking(orgId, service, booking),
      contact: (orgId, id) => book.contact(orgId, id),
    };
    return tracked(appointments, driver);
  },
});

callerVerificationContract('FakeCallerVerification', {
  attemptsPerCall: ATTEMPTS_PER_CALL,
  create: () => {
    const { clock, book, verification, optedOut, textRefusals } = appointmentFakes();
    /** The service the driver's appointments are for, one per organization. */
    const services = new Map<OrgId, ServiceId>();
    let seeded = 0;
    const driver: CallerVerificationDriver = {
      inTransaction,
      setNow: (at) => clock.set(at),
      seedContact: (orgId, seed) => book.addContact(orgId, seed),
      setPin: (orgId, contact, pin) => book.setPin(orgId, contact, pin),
      optOut: (orgId, phone) => {
        optedOut.add(`${orgId} ${phone}`);
      },
      refuseTexts: (orgId, refusal) => {
        if (refusal === null) textRefusals.delete(orgId);
        else textRefusals.set(orgId, refusal);
      },
      seedAppointment: (orgId, seed) => {
        let serviceId = services.get(orgId);
        if (serviceId === undefined) {
          serviceId = book.addService(orgId, { name: 'Haircut', booking: 'book' });
          services.set(orgId, serviceId);
        }
        seeded += 1;
        const hour = String(8 + seeded).padStart(2, '0');
        return book.addAppointment(orgId, {
          contactId: seed.contact,
          name: seed.name,
          serviceId,
          date: '2026-12-15',
          start: `${hour}:00`,
          end: `${hour}:30`,
        });
      },
      seedOutboundTask: (orgId, seed) =>
        book.addTask(orgId, {
          contactId: seed.contact,
          subject: seed.subject === null ? null : { kind: 'appointment', id: seed.subject },
        }),
      codesSent: (orgId) => verification.textsSent(orgId).map(({ to, code }) => ({ to, code })),
      subjectProof: (orgId, callId) => verification.subjectProof(orgId, callId),
    };
    return tracked(verification, driver);
  },
});

// What the tools promise -----------------------------------------------------------------------------

const ORG = 'org_appointments_fakes';
const JANE_PHONE: E164 = '+15145550101';
const JOHN_PHONE: E164 = '+15145550102';

/** An inbound call on an engine that reports key presses (CallContext.keypad), unless `keypad` is false. */
function inbound(callId: string, phone: E164 | null, orgId: OrgId = ORG, keypad = true): CallContext {
  return { orgId, agentId: 'agt_appointments_fakes', callId, direction: 'inbound', taskId: null, phone, keypad };
}

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`expected an item at ${index}, but there are ${items.length}`);
  return item;
}

function distinctSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** The DomainError code the work was refused with, `answered` when it wasn't refused, or `thrown` for any other error. */
async function refusal(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => 'answered',
    (error: unknown) => (isDomainError(error) ? error.code : 'thrown'),
  );
}

describe('the appointment fakes answer what the tools promise (10.3)', () => {
  it("every tool-backed method's answer, in every status, parses with its tool's output schema", async () => {
    const { book, verification, appointments } = appointmentFakes();
    const tx = fakeOrgTransaction(ORG);
    book.setTimeZone(ORG, 'America/Toronto');
    const haircut = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    const consultation = book.addService(ORG, { name: 'Colour consultation', booking: 'request' });
    const alex = book.addStaff(ORG, { name: 'Alex Martin' });
    book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe', pin: '2468' });
    book.addOpenings(ORG, {
      service: haircut,
      staff: alex,
      date: '2026-12-08',
      times: [
        { start: '09:00', end: '09:30' },
        { start: '09:30', end: '10:00' },
        { start: '23:30', end: '24:00' },
      ],
    });
    book.addOpenings(ORG, { service: consultation, date: '2026-12-08', times: [{ start: '11:00', end: '12:00' }] });

    const openings: FindOpeningsOutput[] = [];
    const bookings: BookAppointmentOutput[] = [];
    const lists: FindMyAppointmentOutput[] = [];
    const checks: VerifyCallerOutput[] = [];
    const changes: ChangeAppointmentOutput[] = [];
    const jane = inbound('call_schema', JANE_PHONE);

    const haircuts = await appointments.findOpenings(tx, jane, { service: haircut, date_from: '2026-12-08' });
    openings.push(haircuts);
    openings.push(
      await appointments.findOpenings(tx, jane, { service: haircut, date_from: '2026-12-09', date_to: '2026-12-10' }),
    );
    const consultations = await appointments.findOpenings(tx, jane, { service: consultation, date_from: '2026-12-08' });
    openings.push(consultations);
    const cut = await appointments.bookAppointment(tx, jane, {
      service: haircut,
      slot: nth(haircuts.slots, 0).id,
      name: 'Jane Doe',
      mode: 'book',
    });
    const asked = await appointments.bookAppointment(tx, jane, {
      service: consultation,
      slot: nth(consultations.slots, 0).id,
      name: 'Jane Doe',
      mode: 'book',
    });
    bookings.push(cut, asked);
    lists.push(await appointments.findMyAppointment(tx, jane, {}));

    checks.push(await verification.verify(tx, jane, { method: 'pin' }));
    checks.push(await verification.submitKeypad(tx, jane, '0000'));
    checks.push(await verification.verify(tx, jane, { method: 'text_code' }));
    const code = nth(verification.textsSent(ORG), 0).code;
    checks.push(await verification.verify(tx, jane, { method: 'text_code', value: code }));
    const second = inbound('call_schema_keypad', JANE_PHONE);
    checks.push(await verification.verify(tx, second, { method: 'pin' }));
    checks.push(await verification.submitKeypad(tx, second, '2468'));

    changes.push(
      await appointments.changeAppointment(tx, jane, {
        appointment_id: cut.appointment_id,
        action: 'confirm',
        mode: 'book',
      }),
    );
    lists.push(await appointments.findMyAppointment(tx, jane, {}));
    changes.push(
      await appointments.changeAppointment(tx, jane, {
        appointment_id: cut.appointment_id,
        action: 'reschedule',
        slot: nth(haircuts.slots, 2).id,
        mode: 'book',
      }),
    );
    changes.push(
      await appointments.changeAppointment(tx, jane, {
        appointment_id: asked.appointment_id,
        action: 'cancel',
        mode: 'request',
      }),
    );
    changes.push(
      await appointments.changeAppointment(tx, jane, {
        appointment_id: asked.appointment_id,
        action: 'confirm',
        mode: 'book',
      }),
    );
    changes.push(
      await appointments.changeAppointment(tx, jane, {
        appointment_id: cut.appointment_id,
        action: 'cancel',
        mode: 'book',
      }),
    );

    for (const answer of openings) TOOLS.findOpenings.output.parse(answer);
    for (const answer of bookings) TOOLS.bookAppointment.output.parse(answer);
    for (const answer of lists) TOOLS.findMyAppointment.output.parse(answer);
    for (const answer of checks) TOOLS.verifyCaller.output.parse(answer);
    for (const answer of changes) TOOLS.changeAppointment.output.parse(answer);

    expect(openings.map((answer) => answer.slots.length)).toEqual([3, 0, 1]);
    expect(nth(haircuts.slots, 2).end_time).toBe('24:00');
    expect(haircuts.slots.map((slot) => slot.weekday)).toEqual(['tue', 'tue', 'tue']);
    expect(distinctSorted(bookings.map((answer) => answer.status))).toEqual(['booked', 'requested']);
    expect(
      lists.map((answer) =>
        answer.appointments.map(
          (item) => `${item.weekday} ${item.time} ${item.service} ${item.status} ${item.name_masked}`,
        ),
      ),
    ).toEqual([
      ['tue null null booked J. D.', 'tue null null requested J. D.'],
      ['tue 09:00 Haircut confirmed Jane Doe', 'tue 11:00 Colour consultation requested Jane Doe'],
    ]);
    expect(checks.map((answer) => answer.status)).toEqual([
      'awaiting_keypad',
      'not_verified',
      'code_sent',
      'verified',
      'awaiting_keypad',
      'verified',
    ]);
    expect(changes.map((answer) => answer.result)).toEqual([
      'confirmed',
      'rescheduled',
      'requested',
      'refused',
      'cancelled',
    ]);
  });
});

// The fakes' own controls and readings ---------------------------------------------------------------

describe('FakeAppointmentBook, FakeAppointmentService and FakeCallerVerification', () => {
  it('make the same IDs and codes on every run (README "Fakes": deterministic)', async () => {
    const run = async (): Promise<string[]> => {
      const { book, verification, appointments } = appointmentFakes();
      const tx = fakeOrgTransaction(ORG);
      const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
      const contact = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe', pin: '2468' });
      const [slot = ''] = book.addOpenings(ORG, {
        service,
        date: '2026-12-08',
        times: [{ start: '09:00', end: '09:30' }],
      });
      const jane = inbound('call_ids', JANE_PHONE);
      const booked = await appointments.bookAppointment(tx, jane, { service, slot, name: 'Jane Doe', mode: 'book' });
      await verification.verify(tx, jane, { method: 'text_code' });
      await verification.verify(tx, jane, { method: 'text_code' });
      return [service, contact, slot, booked.appointment_id, ...verification.textsSent(ORG).map((text) => text.code)];
    };
    const first = await run();
    expect(await run()).toEqual(first);
    expect(new Set(first.slice(-2)).size).toBe(2);
    expect(first.slice(-2).every((code) => /^[0-9]{6}$/.test(code))).toBe(true);
  });

  it("refuse a seed that couldn't exist: an appointment at a time the clocks skip or on a slot never offered, a number two contacts share, another contact's appointment as a task's subject", () => {
    const { book } = appointmentFakes();
    const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    const [skipped = '', spanning = '', after = ''] = book.addOpenings(ORG, {
      service,
      date: '2026-03-08',
      times: [
        { start: '02:30', end: '03:00' },
        { start: '01:30', end: '03:30' },
        { start: '03:30', end: '04:00' },
      ],
    });
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    for (const slot of [skipped, spanning]) expect(() => book.addAppointment(ORG, { contactId: jane, slot })).toThrow();
    expect(book.addAppointment(ORG, { contactId: jane, slot: after })).toMatch(/^apt_/);
    for (const [start, end] of [
      ['02:30', '03:30'],
      ['01:30', '02:00'],
    ] as const) {
      expect(() =>
        book.addAppointment(ORG, { contactId: jane, serviceId: service, date: '2026-03-08', start, end }),
      ).toThrow();
    }
    expect(() => book.addContact(ORG, { phone: JANE_PHONE, name: 'Janet Doe' })).toThrow();
    const john = book.addContact(ORG, { phone: JOHN_PHONE, name: 'John Roe' });
    const appointment = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: service,
      date: '2026-12-08',
      start: '10:00',
      end: '10:30',
    });
    expect(() => book.addTask(ORG, { contactId: john, subject: { kind: 'appointment', id: appointment } })).toThrow();
  });

  it("throw a plain Error, not a refusal, when the call's organization isn't the transaction's (README rule 6)", async () => {
    const { book, verification, appointments } = appointmentFakes();
    const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    const elsewhere = inbound('call_wrong_org', JANE_PHONE, 'org_appointments_other');
    const failure = await appointments
      .findOpenings(fakeOrgTransaction(ORG), elsewhere, { service, date_from: '2026-12-08' })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(failure).toBeInstanceOf(Error);
    expect(isDomainError(failure)).toBe(false);
    await expect(verification.verify(fakeOrgTransaction(ORG), elsewhere, { method: 'pin' })).rejects.toThrow();
  });

  it('record each texted code with its number and body, and take the codes a test chooses', async () => {
    const { book, verification } = appointmentFakes({ codes: () => '424242' });
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const tx = fakeOrgTransaction(ORG);
    const call = inbound('call_texts', JANE_PHONE);
    expect((await verification.verify(tx, call, { method: 'text_code' })).status).toBe('code_sent');
    const [text] = verification.textsSent(ORG);
    expect(text).toMatchObject({ orgId: ORG, callId: 'call_texts', contactId: jane, to: JANE_PHONE, code: '424242' });
    expect(text?.body).toContain('424242');
    expect(verification.textsSent('org_appointments_other')).toEqual([]);
    expect((await verification.verify(tx, call, { method: 'text_code', value: '424 242' })).status).toBe('verified');
  });

  it('markVerified unlocks without an attempt, and confirm_subject also meets the identity rule (OUT-6)', async () => {
    const { book, verification } = appointmentFakes();
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const tx = fakeOrgTransaction(ORG);
    verification.markVerified(ORG, 'call_marked', jane, 'pin');
    expect(await verification.state(tx, 'call_marked')).toMatchObject({
      verified: [{ contactId: jane, method: 'pin' }],
      subjectConfirmed: false,
      attemptsLeft: ATTEMPTS_PER_CALL,
    });
    verification.markVerified(ORG, 'call_confirmed', jane, 'confirm_subject');
    expect((await verification.state(tx, 'call_confirmed')).subjectConfirmed).toBe(true);
    expect(verification.subjectProof(ORG, 'call_confirmed')).toBeNull();
  });

  it('treat the ID of a slot never offered as unknown: bookAppointment and a reschedule to it answer not_found (ToolSlotSchema)', async () => {
    const { clock, book, verification, appointments } = appointmentFakes();
    // Friday 30 October 2026, 10:00 in Toronto: the clocks go back on Sunday 1 November.
    clock.set(new Date('2026-10-30T14:00:00Z'));
    book.setTimeZone(ORG, 'America/Toronto');
    const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const slots = book.addOpenings(ORG, {
      service,
      date: '2026-11-01',
      times: [
        { start: '00:30', end: '01:00' },
        { start: '01:00', end: '01:30' },
        { start: '00:00', end: '24:00' },
        { start: '02:00', end: '02:30' },
      ],
    });
    const tx = fakeOrgTransaction(ORG);
    const call = inbound('call_never_offered', JANE_PHONE);
    const offered = await appointments.findOpenings(tx, call, {
      service,
      date_from: '2026-11-01',
      date_to: '2026-11-01',
    });
    expect(offered.slots.map((slot) => slot.id)).toEqual([nth(slots, 3)]);
    const appointment = book.addAppointment(ORG, { contactId: jane, slot: nth(slots, 3) });
    verification.markVerified(ORG, call.callId, jane, 'pin');
    for (const slot of slots.slice(0, 3)) {
      expect(
        await refusal(appointments.bookAppointment(tx, call, { service, slot, name: 'Jane Doe', mode: 'book' })),
      ).toBe('not_found');
      expect(
        await refusal(
          appointments.changeAppointment(tx, call, {
            appointment_id: appointment,
            action: 'reschedule',
            slot,
            mode: 'book',
          }),
        ),
      ).toBe('not_found');
    }
  });

  it('keep the words confirm_subject verified with per organization and call, for subjectProof (verify)', async () => {
    const { book, verification } = appointmentFakes();
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const appointment = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: book.addService(ORG, { name: 'Haircut', booking: 'book' }),
      date: '2026-12-15',
      start: '09:00',
      end: '09:30',
    });
    const task = book.addTask(ORG, { contactId: jane, subject: { kind: 'appointment', id: appointment } });
    const call: CallContext = {
      orgId: ORG,
      agentId: 'agt_appointments_fakes',
      callId: 'call_proof',
      direction: 'outbound',
      taskId: task,
      phone: JANE_PHONE,
    };
    await verification.verify(fakeOrgTransaction(ORG), call, { method: 'confirm_subject', value: 'Yes, it is Jane.' });
    expect(verification.subjectProof(ORG, 'call_proof')).toBe('Yes, it is Jane.');
    expect(verification.subjectProof('org_appointments_other', 'call_proof')).toBeNull();
  });

  it('resolve the service of findOpenings and bookAppointment as KnowledgeService.findService does: an ID with spaces around it, or a name only one service has, compared in NFC on both sides, trimmed, ignoring case, with inner spaces exact (QUESTIONS.md Q150)', async () => {
    const { book, appointments } = appointmentFakes();
    const tx = fakeOrgTransaction(ORG);
    const day = '2026-12-08';
    // NFC writes é as one code point, NFD as an e and a combining accent. Each accented name is stored
    // in one form and asked for in the other, both ways round.
    const composed = (name: string): string => name.normalize('NFC');
    const decomposed = (name: string): string => name.normalize('NFD');
    const haircut = book.addService(ORG, { name: 'Hair cut', booking: 'book' });
    const latte = book.addService(ORG, { name: composed('Café latte'), booking: 'book' });
    const creme = book.addService(ORG, { name: decomposed('Crème brûlée'), booking: 'book' });
    // Two names that are one name once normalized: findService finds neither by it.
    book.addService(ORG, { name: composed('Thé vert'), booking: 'book' });
    book.addService(ORG, { name: decomposed('THÉ VERT'), booking: 'book' });
    const [haircutSlot = ''] = book.addOpenings(ORG, {
      service: haircut,
      date: day,
      times: [{ start: '09:00', end: '09:30' }],
    });
    const [latteSlot = ''] = book.addOpenings(ORG, {
      service: latte,
      date: day,
      times: [{ start: '10:00', end: '10:30' }],
    });
    const [cremeSlot = ''] = book.addOpenings(ORG, {
      service: creme,
      date: day,
      times: [{ start: '11:00', end: '11:30' }],
    });
    const jane = inbound('call_service_names', JANE_PHONE);
    const slotsFor = async (service: string): Promise<string[]> =>
      (await appointments.findOpenings(tx, jane, { service, date_from: day, date_to: day })).slots.map(
        (slot) => slot.id,
      );
    const booking = (service: string, slot: string): Promise<BookAppointmentOutput> =>
      appointments.bookAppointment(tx, jane, { service, slot, name: 'Jane Doe', mode: 'book' });
    expect(await slotsFor(` ${haircut} `)).toEqual([haircutSlot]);
    expect(await slotsFor('  hAIR CUT ')).toEqual([haircutSlot]);
    expect(await slotsFor(decomposed('CAFÉ LATTE'))).toEqual([latteSlot]);
    expect(await slotsFor(composed('crème BRÛLÉE'))).toEqual([cremeSlot]);
    expect(await refusal(slotsFor('Hair  cut'))).toBe('not_found');
    expect(await refusal(slotsFor(composed('thé vert')))).toBe('not_found');
    expect(await refusal(booking('Hair  cut', haircutSlot))).toBe('not_found');
    expect((await booking(decomposed('Café latte'), latteSlot)).status).toBe('booked');
  });

  it("answer verify on an outbound call whose task doesn't exist, or is another organization's, with not_found, with or without appointment_id, and verify no one (QUESTIONS.md Q136)", async () => {
    const { book, verification } = appointmentFakes();
    const tx = fakeOrgTransaction(ORG);
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const appointment = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: book.addService(ORG, { name: 'Haircut', booking: 'book' }),
      date: '2026-12-15',
      start: '09:00',
      end: '09:30',
    });
    const elsewhere = 'org_appointments_other';
    const othersTask = book.addTask(elsewhere, {
      contactId: book.addContact(elsewhere, { phone: JANE_PHONE, name: 'Jane Doe' }),
    });
    for (const [callId, taskId] of [
      ['call_task_missing', 'task_missing'],
      ['call_task_elsewhere', othersTask],
    ] as const) {
      const call: CallContext = {
        orgId: ORG,
        agentId: 'agt_appointments_fakes',
        callId,
        direction: 'outbound',
        taskId,
        phone: JANE_PHONE,
      };
      const words = 'Yes, this is Jane.';
      expect(await refusal(verification.verify(tx, call, { method: 'confirm_subject', value: words }))).toBe(
        'not_found',
      );
      expect(
        await refusal(
          verification.verify(tx, call, { method: 'confirm_subject', value: words, appointment_id: appointment }),
        ),
      ).toBe('not_found');
      expect(await verification.state(tx, callId)).toEqual({
        callId,
        verified: [],
        subjectConfirmed: false,
        pending: null,
        attemptsLeft: ATTEMPTS_PER_CALL,
      });
      expect(verification.subjectProof(ORG, callId)).toBeNull();
    }
  });

  it("searchHorizonDays bounds findOpenings without date_to (10.3: the implementation's search horizon)", async () => {
    const { book, appointments } = appointmentFakes({ searchHorizonDays: 2 });
    const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    book.addOpenings(ORG, { service, date: '2026-12-10', times: [{ start: '09:00', end: '09:30' }] });
    const tx = fakeOrgTransaction(ORG);
    const call = inbound('call_horizon', JANE_PHONE);
    expect((await appointments.findOpenings(tx, call, { service, date_from: '2026-12-08' })).slots).toEqual([]);
    expect((await appointments.findOpenings(tx, call, { service, date_from: '2026-12-09' })).slots).toHaveLength(1);
  });

  it('a reschedule makes a confirmed appointment booked again and keeps a requested one requested (QUESTIONS.md Q137)', async () => {
    const { book, verification, appointments } = appointmentFakes();
    const service = book.addService(ORG, { name: 'Haircut', booking: 'book' });
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const [first = '', second = ''] = book.addOpenings(ORG, {
      service,
      date: '2026-12-09',
      times: [
        { start: '09:00', end: '09:30' },
        { start: '10:00', end: '10:30' },
      ],
    });
    const confirmed = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: service,
      date: '2026-12-08',
      start: '09:00',
      end: '09:30',
      status: 'confirmed',
    });
    const requested = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: service,
      date: '2026-12-08',
      start: '11:00',
      end: '11:30',
      status: 'requested',
    });
    const tx = fakeOrgTransaction(ORG);
    const call = inbound('call_reading', JANE_PHONE);
    verification.markVerified(ORG, call.callId, jane, 'pin');
    for (const [appointment, slot] of [
      [confirmed, first],
      [requested, second],
    ] as const) {
      const answer = await appointments.changeAppointment(tx, call, {
        appointment_id: appointment,
        action: 'reschedule',
        slot,
        mode: 'book',
      });
      expect(answer.result).toBe('rescheduled');
    }
    expect((await appointments.get(tx, confirmed))?.status).toBe('booked');
    expect((await appointments.get(tx, requested))?.status).toBe('requested');
  });

  it('changeRequests lists the changes recorded for the organization, oldest first, with the slot asked for', async () => {
    const { book, verification, appointments, clock } = appointmentFakes();
    const service = book.addService(ORG, { name: 'Haircut', booking: 'request' });
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe' });
    const [slot = ''] = book.addOpenings(ORG, {
      service,
      date: '2026-12-09',
      times: [{ start: '09:00', end: '09:30' }],
    });
    const appointment = book.addAppointment(ORG, {
      contactId: jane,
      serviceId: service,
      date: '2026-12-08',
      start: '09:00',
      end: '09:30',
    });
    const tx = fakeOrgTransaction(ORG);
    const call = inbound('call_requests', JANE_PHONE);
    verification.markVerified(ORG, call.callId, jane, 'text_code');
    await appointments.changeAppointment(tx, call, {
      appointment_id: appointment,
      action: 'reschedule',
      slot,
      mode: 'book',
    });
    clock.advance(MINUTE_MS);
    await appointments.changeAppointment(tx, call, { appointment_id: appointment, action: 'cancel', mode: 'request' });
    expect(book.changeRequests(ORG).map(({ action, slotId: asked, callId }) => ({ action, asked, callId }))).toEqual([
      { action: 'reschedule', asked: slot, callId: 'call_requests' },
      { action: 'cancel', asked: null, callId: 'call_requests' },
    ]);
    expect(book.changeRequests('org_appointments_other')).toEqual([]);
  });
});

describe('CallerPinSchema (CALLER_VERIFICATION; QUESTIONS.md Q239)', () => {
  const { PIN_MIN_DIGITS: min, PIN_MAX_DIGITS: max } = CALLER_VERIFICATION;

  it('accepts the shortest and the longest PIN of digits', () => {
    expect(CallerPinSchema.safeParse('1'.repeat(min)).success).toBe(true);
    expect(CallerPinSchema.safeParse('9'.repeat(max)).success).toBe(true);
  });

  it('refuses a PIN that is too short, too long or not only the digits 0 to 9', () => {
    const refused = [
      '',
      '1'.repeat(min - 1),
      '1'.repeat(max + 1),
      `${'1'.repeat(min - 1)}a`,
      `${'1'.repeat(min)}#`,
      ' 1234',
    ];
    for (const pin of refused) expect([pin, CallerPinSchema.safeParse(pin).success]).toEqual([pin, false]);
  });

  it('the fake book refuses to seed or set a PIN the schema refuses, and a new PIN unlocks', () => {
    const { book } = appointmentFakes();
    const short = '1'.repeat(min - 1);
    expect(() => book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe', pin: short })).toThrow();
    const jane = book.addContact(ORG, { phone: JANE_PHONE, name: 'Jane Doe', pin: '1'.repeat(min) });
    expect(() => book.setPin(ORG, jane, short)).toThrow();
    book.setPin(ORG, jane, '2'.repeat(max));
  });
});
