export interface UnavailableAction {
  id: string;
  label: string;
  reason: string;
}
export interface HostStatus {
  platform: string;
  architecture: string;
  version: string;
  loopbackOnly: boolean;
  lanEnabled: boolean;
  hostActionsAvailable: boolean;
  browserSessionSeparate: boolean;
  limitations: string[];
  unavailableActions: UnavailableAction[];
}

type Fallback = { restart: string; stop: string; network: string };

const FALLBACKS: Record<string, Fallback> = {
  win32: {
    restart:
      'On Windows, restart the service from Services (services.msc) or `sc.exe start <service-name>` after stopping it, or run the local account CLI on this machine. Host process control is not exposed over HTTP, and LAN/host control requires explicit R1 enablement, which is not enabled.',
    stop: 'On Windows, stopping the service from Services (services.msc) or `sc.exe stop <service-name>` would end this browser session. Host process control is not exposed over HTTP.',
    network:
      'On Windows, network exposure is governed by the loopback bind and Windows Firewall; changing it requires explicit R1 enablement (authenticated HTTPS and documented trust setup) and is not available from the browser.',
  },
  darwin: {
    restart:
      'On macOS, restart the service with `launchctl kickstart -k gui/$(id -u)/<service-label>` (or the Homebrew service manager) from a local terminal. Host process control is not exposed over HTTP, and LAN/host control requires explicit R1 enablement, which is not enabled.',
    stop: 'On macOS, `launchctl bootout gui/$(id -u)/<service-label>` would end this browser session. Host process control is not exposed over HTTP.',
    network:
      'On macOS, network exposure is governed by the loopback bind and the firewall; changing it requires explicit R1 enablement (authenticated HTTPS and documented trust setup) and is not available from the browser.',
  },
  linux: {
    restart:
      'On Linux, restart the service with `systemctl restart <service-name>` (or your init system) from a local terminal. Host process control is not exposed over HTTP, and LAN/host control requires explicit R1 enablement, which is not enabled.',
    stop: 'On Linux, `systemctl stop <service-name>` would end this browser session. Host process control is not exposed over HTTP.',
    network:
      'On Linux, network exposure is governed by the loopback bind and the host firewall; changing it requires explicit R1 enablement (authenticated HTTPS and documented trust setup) and is not available from the browser.',
  },
};
const UNKNOWN_FALLBACK: Fallback = {
  restart:
    'This operating system is not specifically supported for host controls. Use the local service manager or a local terminal on this machine to restart the service; host process control is not exposed over HTTP, and LAN/host control requires explicit R1 enablement, which is not enabled.',
  stop: 'This operating system is not specifically supported for host controls. Use the local service manager or a local terminal on this machine; stopping the service would end this browser session.',
  network:
    'This operating system is not specifically supported for host controls. Network exposure changes require explicit R1 enablement (authenticated HTTPS and documented trust setup) and are not available from the browser.',
};

export function buildHostStatus(
  platform: string,
  architecture: string,
  version: string,
): HostStatus {
  const fb = FALLBACKS[platform] ?? UNKNOWN_FALLBACK;
  return {
    platform,
    architecture,
    version,
    loopbackOnly: true,
    lanEnabled: false,
    hostActionsAvailable: false,
    browserSessionSeparate: true,
    limitations: [
      'LAN access is not enabled (R1); the server binds to loopback only.',
      ...(FALLBACKS[platform]
        ? []
        : [
            `Unsupported operating system "${platform}": host guidance falls back to the local service manager.`,
          ]),
      'Host process control is not exposed over HTTP; use the local service controls on this machine.',
    ],
    unavailableActions: [
      { id: 'restart-service', label: 'Restart service', reason: fb.restart },
      { id: 'stop-service', label: 'Stop service', reason: fb.stop },
      { id: 'change-network', label: 'Change network exposure', reason: fb.network },
    ],
  };
}
