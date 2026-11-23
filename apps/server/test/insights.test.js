import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { median, summarize } from '../src/insights/stats.js';

const MINUTE = 60_000;
const since = new Date('2026-10-01T00:00:00Z');
const until = new Date('2026-10-03T12:00:00Z');
const at = (minutes) => new Date(new Date('2026-10-02T10:00:00Z').getTime() + minutes * MINUTE);

function incident(id, overrides = {}) {
  return {
    _id: id,
    number: Number(id.slice(1)),
    title: `incident ${id}`,
    severity: 'critical',
    status: 'resolved',
    suspectedService: 'checkout',
    startedAt: at(0),
    resolvedAt: at(10),
    ...overrides,
  };
}

const empty = { investigations: [], actions: [], postmortems: [], usage: [], since, until };

describe('median', () => {
  it('takes the middle value, or the mean of the two middle ones', () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });

  it('ignores missing values and has none for an empty list', () => {
    assert.equal(median([null, 2, undefined]), 2);
    assert.equal(median([]), null);
  });
});

describe('incident insights', () => {
  it('times each step from the start of the incident', () => {
    const result = summarize({
      ...empty,
      incidents: [incident('i1')],
      investigations: [
        { incident: 'i1', status: 'completed', startedAt: at(1), finishedAt: at(3), usage: { requests: 4 } },
        { incident: 'i1', status: 'completed', startedAt: at(6), finishedAt: at(7), usage: { requests: 2 } },
      ],
      actions: [{ incident: 'i1', status: 'verified', type: 'rollback', finishedAt: at(8) }],
    });

    // the first finished investigation counts, not the later one
    assert.equal(result.timing.toRootCause.median, 3 * MINUTE);
    assert.equal(result.timing.toFix.median, 8 * MINUTE);
    assert.equal(result.timing.toResolve.median, 10 * MINUTE);
  });

  it('leaves open incidents out of the time to resolve', () => {
    const result = summarize({
      ...empty,
      incidents: [incident('i1'), incident('i2', { status: 'open', resolvedAt: undefined })],
    });
    assert.deepEqual(result.timing.toResolve, { median: 10 * MINUTE, count: 1 });
    assert.equal(result.totals.open, 1);
  });

  it('takes the cause from the latest finished investigation', () => {
    const hypotheses = (causeType) => ({ hypotheses: [{ causeType, confidence: 0.8 }] });
    const result = summarize({
      ...empty,
      incidents: [incident('i1'), incident('i2')],
      investigations: [
        {
          incident: 'i1',
          status: 'completed',
          startedAt: at(1),
          finishedAt: at(2),
          result: hypotheses('slow_dependency'),
        },
        { incident: 'i1', status: 'completed', startedAt: at(4), finishedAt: at(5), result: hypotheses('bad_deploy') },
      ],
    });
    assert.deepEqual(
      result.byCause.map(({ name, incidents }) => [name, incidents]),
      [
        ['bad_deploy', 1],
        ['not_investigated', 1],
      ],
    );
  });

  it('counts every day of the window, quiet ones included', () => {
    const result = summarize({ ...empty, incidents: [incident('i1'), incident('i2', { severity: 'warning' })] });
    assert.deepEqual(result.perDay, [
      { day: '2026-10-01', critical: 0, warning: 0 },
      { day: '2026-10-02', critical: 1, warning: 1 },
      { day: '2026-10-03', critical: 0, warning: 0 },
    ]);
  });

  it('rates fixes on the ones that ran, and follows the AI proposals', () => {
    const result = summarize({
      ...empty,
      incidents: [incident('i1')],
      actions: [
        { incident: 'i1', status: 'verified', type: 'rollback', source: { kind: 'investigation' } },
        { incident: 'i1', status: 'failed', type: 'scale', source: { kind: 'investigation' } },
        { incident: 'i1', status: 'rejected', type: 'restart', source: { kind: 'investigation' } },
        { incident: 'i1', status: 'verified', type: 'rollback', source: { kind: 'responder' } },
        { incident: 'i1', status: 'superseded', type: 'restart', source: { kind: 'investigation' } },
      ],
    });

    assert.equal(result.fixes.successRate, 2 / 3);
    assert.deepEqual(result.fixes.byType.rollback, { verified: 2, failed: 0, rejected: 0 });
    assert.deepEqual(result.ai.fixes, { proposed: 4, approved: 2, rejected: 1, verified: 1, failed: 1 });
  });
});

describe('delivery (DORA)', () => {
  const deploy = (service, minutes, changeCause = `release of ${service}`) => ({
    service,
    at: at(minutes),
    changeCause,
  });
  const investigated = (id, service, causeType) => ({
    incident: id,
    status: 'completed',
    startedAt: at(1),
    finishedAt: at(2),
    result: { hypotheses: [{ service, causeType, confidence: 0.9 }] },
  });

  it('counts deployments per day, leaving out the rollbacks OpsPilot ran as fixes', () => {
    const result = summarize({
      ...empty,
      incidents: [],
      deployments: [
        deploy('checkout', -300),
        deploy('checkout', -5),
        deploy('payments', 30),
        deploy('inventory', 600),
        deploy('checkout', 8, 'OpsPilot INC-7: Roll back checkout 1.4.2 → 1.4.1 (revision 5 → 4), approved by Dana'),
      ],
    });

    assert.equal(result.delivery.deployments, 4);
    // 4 over the two and a half days of the window
    assert.equal(result.delivery.perDay, 1.6);
  });

  it('blames a change-caused incident on the latest deployment of its service in the hour before', () => {
    const result = summarize({
      ...empty,
      incidents: [
        incident('i1'),
        // A second incident from the same release fails it only once
        incident('i2', { startedAt: at(20) }),
        incident('i3'),
        incident('i4', { startedAt: at(200) }),
      ],
      investigations: [
        investigated('i1', 'checkout', 'bad_deploy'),
        investigated('i2', 'checkout', 'bad_deploy'),
        // Not caused by a change
        investigated('i3', 'payments', 'slow_dependency'),
        // Caused by a change, but no deployment of payments in the hour before
        investigated('i4', 'payments', 'config_change'),
      ],
      deployments: [deploy('checkout', -120), deploy('checkout', -5), deploy('payments', 10), deploy('inventory', -2)],
    });

    assert.equal(result.delivery.failed, 1);
    assert.equal(result.delivery.changeFailureRate, 1 / 4);
  });

  it('times the restore up to the moment the last alert stopped firing', () => {
    const result = summarize({
      ...empty,
      incidents: [incident('i1'), incident('i2'), incident('i3', { status: 'open' }), incident('i4')],
      alerts: [
        { incident: 'i1', status: 'resolved', endsAt: at(4) },
        { incident: 'i1', status: 'resolved', endsAt: at(6) },
        { incident: 'i2', status: 'resolved', endsAt: at(2) },
        // Still firing, so not restored yet; i4 has no alerts at all
        { incident: 'i3', status: 'resolved', endsAt: at(3) },
        { incident: 'i3', status: 'firing' },
      ],
    });

    assert.deepEqual(result.delivery.timeToRestore, { median: 4 * MINUTE, count: 2 });
    // Resolving waits for 5 quiet minutes on top
    assert.equal(result.timing.toResolve.median, 10 * MINUTE);
  });

  it('has no rate without deployments', () => {
    const result = summarize({ ...empty, incidents: [incident('i1')] });
    assert.deepEqual(
      { ...result.delivery, timeToRestore: undefined },
      { deployments: 0, perDay: 0, failed: 0, changeFailureRate: null, timeToRestore: undefined },
    );
  });
});
