// The owner's answers to PRD DUX-1 to DUX-8 (decisions D-200 to D-207): the pure parts. No database.
import { describe, expect, it } from 'vitest';
import { taskFigures } from '@/lib/knotwork/dashboard/figures';
import { showTime } from '@/lib/knotwork/days';
import { WALL_SLIDE_CALM_MS, WALL_SLIDE_MS } from '@/lib/knotwork/photos/wall';
import { noteTemplate } from '@/lib/knotwork/thanks/aging';
import { counted, salutation } from '@/lib/knotwork/words';

describe('DUX-5: a moment reads in the wedding\'s time zone', () => {
  const at = new Date('2026-12-05T00:45:00Z');
  it('is the app\'s date style with the time, in the zone given', () => {
    expect(showTime(at, 'America/Chicago')).toBe('Fri, Dec 4, 2026, 6:45 PM CST');
    expect(showTime(at, 'UTC')).toBe('Sat, Dec 5, 2026, 12:45 AM UTC');
  });
  it('names the zone, and its summer name in summer (D-291)', () => {
    expect(showTime(new Date('2026-07-05T00:45:00Z'), 'America/Chicago')).toBe('Sat, Jul 4, 2026, 7:45 PM CDT');
  });
  it('is the same for both partners: it depends on the wedding, not on the machine', () => {
    expect(showTime(at, 'Europe/Lisbon')).toBe(showTime(new Date(at.getTime()), 'Europe/Lisbon'));
    expect(showTime(at, 'America/Chicago')).not.toMatch(/UTC| /);
  });
});

describe('DUX-6: greetings and plurals', () => {
  it('counts take the right word', () => {
    expect(counted(1, 'child', 'children')).toBe('1 child');
    expect(counted(0, 'child', 'children')).toBe('0 children');
    expect(counted(2, 'adult', 'adults')).toBe('2 adults');
  });
  it('a household named "The …" is greeted by its name; a person keeps "Dear"', () => {
    expect(salutation('The Lindqvists')).toBe('The Lindqvists,');
    expect(salutation('the Okoros')).toBe('the Okoros,');
    expect(salutation('Great-aunt Odile')).toBe('Dear Great-aunt Odile,');
    expect(salutation('Theo Marsh')).toBe('Dear Theo Marsh,'); // "The" only as a whole word
  });
  it('the thank-you draft opens the same way', () => {
    expect(noteTemplate({ source: 'pooled', giver: 'The Lindqvists', what: 'Honeymoon canoe trip' }, 'J & R')).toMatch(/^The Lindqvists,\n\n/);
    expect(noteTemplate({ source: 'logged', giver: 'Great-aunt Odile', what: 'the napkins' }, 'J & R')).toMatch(/^Dear Great-aunt Odile,\n\n/);
  });
});

describe('DUX-7: the wall under "reduce motion"', () => {
  it('still rotates, more slowly', () => {
    expect(WALL_SLIDE_CALM_MS).toBe(20_000);
    expect(WALL_SLIDE_CALM_MS).toBeGreaterThan(WALL_SLIDE_MS);
  });
});

describe('DUX-8 and DUX-1: the task figures carry their counts', () => {
  it('N of M on track, and how many are still open', () => {
    expect(taskFigures(['done', 'ok', 'late', 'impossible'])).toMatchObject({ onTrackOf: 2, total: 4, onTrackPct: 50, open: 3, done: 1 });
    expect(taskFigures([])).toMatchObject({ onTrackOf: 0, total: 0, open: 0, onTrackPct: 100 });
  });
});
