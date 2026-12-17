import { describe, expect, it } from 'vitest';
import {
  addMonths,
  allocateInstallments,
  buildMonthlySchedule,
  todayInJakarta,
} from './installment-schedule';

const d = (value: string) => new Date(`${value}T00:00:00.000Z`);

describe('allocateInstallments', () => {
  const schedule = [
    { installmentOrder: 2, dueDate: d('2026-02-01'), amount: '100.00' },
    { installmentOrder: 1, dueDate: d('2026-01-01'), amount: '100.00' },
    { installmentOrder: 3, dueDate: d('2026-03-01'), amount: '100.00' },
  ];

  it('applies the money paid to the oldest installment first', () => {
    const result = allocateInstallments(schedule, '150', d('2026-02-15'));
    expect(result.map((r) => [r.installmentOrder, r.status])).toEqual([
      [1, 'PAID'],
      [2, 'PARTIALLY_PAID'],
      [3, 'UNPAID'],
    ]);
    expect(result[1].paidAmount).toBe('50.00');
    expect(result[1].outstanding).toBe('50.00');
  });

  it('marks unpaid installments due before today as overdue', () => {
    const result = allocateInstallments(schedule, '150', d('2026-02-15'));
    expect(result.map((r) => r.isOverdue)).toEqual([false, true, false]);
  });

  it('is never overdue on the due date itself', () => {
    const result = allocateInstallments(schedule, 0, d('2026-01-01'));
    expect(result[0].isOverdue).toBe(false);
  });

  it('handles no payment and overpayment', () => {
    expect(
      allocateInstallments(schedule, null, d('2026-01-01')).map(
        (r) => r.status,
      ),
    ).toEqual(['UNPAID', 'UNPAID', 'UNPAID']);
    expect(
      allocateInstallments(schedule, '999', d('2026-01-01')).every(
        (r) => r.status === 'PAID',
      ),
    ).toBe(true);
  });
});

describe('buildMonthlySchedule', () => {
  it('splits the total with the remainder on the last installment', () => {
    expect(buildMonthlySchedule('100.00', 3, d('2026-01-15'))).toEqual([
      { installmentOrder: 1, dueDate: d('2026-01-15'), amount: '33.33' },
      { installmentOrder: 2, dueDate: d('2026-02-15'), amount: '33.33' },
      { installmentOrder: 3, dueDate: d('2026-03-15'), amount: '33.34' },
    ]);
  });

  it('refuses more than four installments', () => {
    expect(() => buildMonthlySchedule('100', 5, d('2026-01-01'))).toThrow();
    expect(() => buildMonthlySchedule('100', 0, d('2026-01-01'))).toThrow();
  });
});

describe('addMonths', () => {
  it('falls back to the last day of a shorter month', () => {
    expect(addMonths(d('2026-01-31'), 1)).toEqual(d('2026-02-28'));
    expect(addMonths(d('2026-11-30'), 3)).toEqual(d('2027-02-28'));
  });
});

describe('todayInJakarta', () => {
  it('uses the Jakarta calendar date', () => {
    expect(todayInJakarta(new Date('2026-01-31T18:00:00.000Z'))).toEqual(
      d('2026-02-01'),
    );
  });
});
