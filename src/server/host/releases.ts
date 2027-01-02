import { VERSION } from '../version.js';

/** Dated, read-only release history. Newest first; first entry must match VERSION (drift-guarded by tests). */
export interface ReleaseNote {
  version: string;
  date: string;
  notes: string[];
}

export const RELEASE_NOTES: ReleaseNote[] = [
  {
    version: VERSION,
    date: '2027-01-02',
    notes: [
      'S17 host controls: loopback-only host status, platform limitations explained, and host actions gated until R1 LAN enablement.',
      'Release history is shown here, read-only, with a date for each release.',
      'Browser session actions are kept separate from host controls and never claim to act on the host.',
    ],
  },
];
