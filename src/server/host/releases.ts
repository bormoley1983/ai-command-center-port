/** Dated, read-only release history. Historical entries are pinned to
 * fixed versions/dates so a VERSION bump cannot silently relabel them. */
export interface ReleaseNote {
  version: string;
  date: string;
  notes: string[];
}

export const PINNED_RELEASE_NOTES: ReleaseNote[] = [
  {
    version: '0.1.0',
    date: '2027-01-02',
    notes: [
      'S17 host controls: loopback-only host status, platform limitations explained, and host actions gated until R1 LAN enablement.',
      'Release history is shown here, read-only, with a date for each release.',
      'Browser session actions are kept separate from host controls and never claim to act on the host.',
    ],
  },
];

/** Newest first. Adds a distinct current entry when the running version
 * has no pinned entry yet (date supplied by caller for determinism). */
export function getReleaseHistory(version: string, today: () => string): ReleaseNote[] {
  if (PINNED_RELEASE_NOTES.some((r) => r.version === version)) {
    return PINNED_RELEASE_NOTES;
  }
  return [
    {
      version,
      date: today(),
      notes: ['Current version. Add dated release notes before publishing this release.'],
    },
    ...PINNED_RELEASE_NOTES,
  ];
}
