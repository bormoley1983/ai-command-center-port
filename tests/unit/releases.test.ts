import { describe, expect, it } from 'vitest';
import { PINNED_RELEASE_NOTES, getReleaseHistory } from '../../src/server/host/releases.js';

describe('release history pinning', () => {
  it('pins historical entries to fixed version/date, independent of current VERSION', () => {
    expect(PINNED_RELEASE_NOTES[0]).toMatchObject({ version: '0.1.0', date: '2027-01-02' });
    expect(getReleaseHistory('0.1.0', () => '2027-01-03')).toEqual(PINNED_RELEASE_NOTES);
  });
  it('adds a distinct current entry when the running version is not pinned', () => {
    const history = getReleaseHistory('0.2.0', () => '2027-02-01');
    expect(history[0]).toMatchObject({ version: '0.2.0', date: '2027-02-01' });
    expect(history[1]).toMatchObject({ version: '0.1.0', date: '2027-01-02' });
    expect(new Set(history.map((r) => r.version)).size).toBe(history.length);
  });
});
