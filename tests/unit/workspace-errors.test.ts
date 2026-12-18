/**
 * F6 — typed workspace error factories (src/server/workspace/errors.ts).
 *
 * Pins the reservation-ownership conflict envelope for both owner states:
 * a known owner row (migration-9 process id) and the pre-v9 unknown-owner
 * case (null owner id). Typed 409 with an explicit reconciliation pointer.
 */
import { describe, it, expect } from 'vitest';
import { reservationOwnershipError } from '../../src/server/workspace/errors.js';

describe('reservationOwnershipError', () => {
  it('names the owning process for a known owner', () => {
    const error = reservationOwnershipError(7, 42, 99);
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain('process 42');
    expect(error.message).toContain('process 99');
    expect(error.message).toContain('reconcileReservationOwnership');
  });

  it('names an unknown pre-v9 owner when the owner id is null', () => {
    const error = reservationOwnershipError(7, null, 99);
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain('an unknown (pre-v9) owner');
    expect(error.message).toContain('process 99');
  });
});
