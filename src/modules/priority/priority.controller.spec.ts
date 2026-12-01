import { describe, expect, it, vi } from 'vitest';
import { PriorityController } from './priority.controller';

// RIO-FR-022 (c) / RIO-FR-023 (b) — the two routes pass the body straight to
// the service, which owns the rules (reason required, only upwards, logging).
describe('PriorityController — raise level and equity flag', () => {
  const priority = {
    raiseLevel: vi.fn().mockResolvedValue({ id: 'p1', level: 'critical' }),
    setEquityFlag: vi.fn().mockResolvedValue({ id: 'p1', equityFlag: true }),
  };
  const controller = new PriorityController(priority as never, {} as never, {} as never);

  it('raises the level with the reason', async () => {
    await expect(controller.raiseLevel('p1', { level: 'critical', reason: 'Critical KPI alert' })).resolves.toMatchObject({
      level: 'critical',
    });
    expect(priority.raiseLevel).toHaveBeenCalledWith('p1', 'critical', 'Critical KPI alert');
  });

  it("sets the analyst's equity value with the reason", async () => {
    await expect(controller.setEquityFlag('p1', { flagged: true, reason: 'Gap between women and men' })).resolves.toMatchObject({
      equityFlag: true,
    });
    expect(priority.setEquityFlag).toHaveBeenCalledWith('p1', true, 'Gap between women and men');
  });
});
