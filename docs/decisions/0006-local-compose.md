# 0006. Local Compose deployment (experimental)

Status: accepted for the optional local flow; validation pending.

The Node service continues to bind to its existing loopback address. A separate nginx proxy shares the app's network namespace and forwards its port 8080 to the app's 127.0.0.1:3000, preserving Host and Origin. Compose publishes the shared namespace's port on 127.0.0.1 on the host. SQLite lives in a named volume, and the compiled account CLI runs interactively in the app container against that same volume. No workspace mounts are supplied by default. Both services must be brought down and up together when restarting or recovering, because recreating only the app can strand the proxy in an obsolete namespace.

The proxy listens on container interfaces, so host-loopback publishing does not prevent access by other processes with access to the container network; they can spoof a loopback Host header. The Docker host, daemon, and attached networks are trusted; this is not a LAN security boundary or execution containment. Remote providers require HTTPS under existing endpoint policy. A locally running provider can be made reachable via an explicitly arranged shared network namespace; host loopback and container loopback are different. This flow does not claim host filesystem or CLI-agent access.

This avoids relaxing the app's global bind guard. It adds an operational proxy and image supply-chain dependency; neither proxy configuration nor container behavior has been verified until the real Docker acceptance checks are run. See [acceptance](../acceptance/container-acceptance.md) and the backlog.
