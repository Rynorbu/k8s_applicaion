import { describe, expect, it } from 'vitest';
import { formatMoney, formatPercent, shiftIso } from '../src/lib/format.js';
import { newTraceHeaders } from '../src/api/client.js';

describe('format helpers', () => {
  it('formats money in ngultrum (BTN) only', () => {
    expect(formatMoney(1234.5)).toBe('Nu. 1,234.50');
    expect(formatMoney(1234.5, 'USD')).toBe('Nu. 1,234.50');
    expect(formatMoney(123456)).toBe('Nu. 1,23,456.00');
    expect(formatMoney(-40)).toBe('-Nu. 40.00');
    expect(formatMoney(5, 'BTN', { signed: true })).toBe('+Nu. 5.00');
    expect(formatMoney(null)).toBe('Nu. 0.00');
  });
  it('formats percentages and shifts dates', () => {
    expect(formatPercent(12.345)).toBe('12.3%');
    expect(formatPercent(null)).toBe('—');
    expect(shiftIso('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('trace headers', () => {
  it('produces valid W3C traceparent headers', () => {
    const h = newTraceHeaders();
    expect(h.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(h['x-correlation-id']).toMatch(/^web-[0-9a-f]{24}$/);
  });
});
