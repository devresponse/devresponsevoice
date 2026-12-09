// voice.tool.duration (13.4 "tool answer: p95 under 800 ms"; contracts METRICS, Q269): one data point
// per call to the dispatcher, `ok` for an output and `error` for every error answer, those refused
// before any transaction included (QUESTIONS.md Q7).

import { type CallContext, DomainError, METRICS } from '@devresponse/voice-contracts';
import {
  FakeAppointmentBook,
  FakeAppointmentService,
  FakeCallCommands,
  FakeCallerVerification,
  FakeConsentService,
  FakeKnowledgeService,
  FakeMessageService,
  FakeTaskService,
  FakeTransactionRunner,
} from '@devresponse/voice-contracts/fakes';
import { type MetricsRecorder, recordMetrics } from '@devresponse/voice-core/testing';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { createToolDispatcher } from '../src/dispatcher.ts';
import { recordingLogger } from './logs.ts';

const CTX: CallContext = {
  orgId: 'org_tools_duration',
  agentId: 'agt_tools_duration',
  callId: 'call_tools_duration',
  direction: 'inbound',
  taskId: null,
  // Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
  phone: '+15145550131',
  keypad: true,
};

function dispatcher(runner = new FakeTransactionRunner()) {
  const book = new FakeAppointmentBook();
  const verification = new FakeCallerVerification({ book, attemptsPerCall: 3 });
  const tasks = new FakeTaskService({ callbackDelaySeconds: 900 });
  const services = {
    knowledge: new FakeKnowledgeService(),
    messages: new FakeMessageService({ tasks }),
    appointments: new FakeAppointmentService({ book, verification }),
    verification,
    consent: new FakeConsentService({ verification }),
    calls: new FakeCallCommands(),
    tasks,
  };
  return {
    services,
    runner,
    subject: createToolDispatcher({ services, inTransaction: runner.inTransaction, logger: recordingLogger().logger }),
  };
}

describe('voice.tool.duration', () => {
  let recorder: MetricsRecorder;

  beforeEach(() => {
    recorder = recordMetrics();
  });
  afterEach(() => recorder.stop());

  const outcomes = () =>
    recorder.points(METRICS.TOOL_DURATION).map((point) => [point.attributes.tool, point.attributes.outcome]);

  it('records one ok point for an output, with a duration in milliseconds', async () => {
    const { subject } = dispatcher();
    expect((await subject.call(CTX, 'getOrgHours', {})).ok).toBe(true);
    const points = recorder.points(METRICS.TOOL_DURATION);
    expect(outcomes()).toEqual([['getOrgHours', 'ok']]);
    expect(points[0]?.value).toBeGreaterThanOrEqual(0);
    expect(points[0]?.value).toBeLessThan(60_000);
  });

  it('records one error point for every error answer, before the transaction or in it', async () => {
    const { subject, services, runner } = dispatcher();
    services.messages.takeMessage = async () => {
      throw new DomainError('conflict', 'A message is being taken.');
    };
    services.knowledge.getServices = async () => {
      throw new Error('down');
    };
    await subject.call(CTX, 'setTaskOutcome', { outcome: 'completed' }); // not offered inbound
    await subject.call(CTX, 'searchKnowledge', { query: '  ' }); // invalid input
    await subject.call(CTX, 'changeAppointment', { appointment_id: 'apt_1', action: 'confirm', mode: 'book' }); // a gate
    await subject.call(CTX, 'takeMessage', { body: 'Hello' }); // the service refuses
    await subject.call(CTX, 'getServices', {}); // unavailable
    runner.failNextCommit();
    await subject.call(CTX, 'getOrgHours', {}); // a failed commit
    expect(outcomes()).toEqual([
      ['setTaskOutcome', 'error'],
      ['searchKnowledge', 'error'],
      ['changeAppointment', 'error'],
      ['takeMessage', 'error'],
      ['getServices', 'error'],
      ['getOrgHours', 'error'],
    ]);
    expect(runner.transactions).toHaveLength(4);
  });

  it('records a name that is no tool as other, once per call', async () => {
    const { subject } = dispatcher();
    await subject.call(CTX, 'cancelAllAppointments' as 'getOrgHours', {});
    await subject.call(CTX, '__proto__' as 'getOrgHours', {});
    expect(outcomes()).toEqual([
      ['other', 'error'],
      ['other', 'error'],
    ]);
  });
});
