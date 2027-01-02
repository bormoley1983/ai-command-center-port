import { describe, expect, it } from 'vitest';
import { buildHostStatus } from '../../src/server/host/status.js';

describe('buildHostStatus platform-specific reasons', () => {
  it('gives Windows service-manager guidance', () => {
    const h = buildHostStatus('win32', 'x64', '0.1.0');
    expect(h.platform).toBe('win32');
    const restart = h.unavailableActions.find((a) => a.id === 'restart-service')!;
    expect(restart.reason).toMatch(/Windows Service|services\.msc|sc\.exe/i);
    expect(restart.reason).not.toMatch(/systemctl|launchctl/i);
  });
  it('gives Linux systemd guidance', () => {
    const h = buildHostStatus('linux', 'x64', '0.1.0');
    const restart = h.unavailableActions.find((a) => a.id === 'restart-service')!;
    expect(restart.reason).toMatch(/systemctl/i);
    expect(h.unavailableActions.find((a) => a.id === 'stop-service')!.reason).toMatch(/systemctl/i);
  });
  it('gives macOS launchd guidance', () => {
    const h = buildHostStatus('darwin', 'arm64', '0.1.0');
    const restart = h.unavailableActions.find((a) => a.id === 'restart-service')!;
    expect(restart.reason).toMatch(/launchctl|launchd/i);
  });
  it('falls back to a distinct unknown-platform instruction', () => {
    const h = buildHostStatus('freebsd', 'x64', '0.1.0');
    const restart = h.unavailableActions.find((a) => a.id === 'restart-service')!;
    expect(restart.reason).toMatch(/operating system|service manager|local terminal/i);
    expect(h.limitations.join(' ')).toMatch(/unknown|unsupported/i);
  });
  it('keeps every reason distinct across actions and reports loopback/LAN gating', () => {
    const reasons = buildHostStatus('linux', 'x64', '0.1.0').unavailableActions.map(
      (a) => a.reason,
    );
    expect(new Set(reasons).size).toBe(reasons.length);
    const h = buildHostStatus('linux', 'x64', '0.1.0');
    expect(h.loopbackOnly).toBe(true);
    expect(h.lanEnabled).toBe(false);
    expect(h.hostActionsAvailable).toBe(false);
    expect(h.version).toBe('0.1.0');
  });
});
