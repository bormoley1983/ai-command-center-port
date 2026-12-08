# ADR 0004: Web Framework Selection

## Status

Accepted — implemented and validated in F0 (2026-12-05). Fastify 5 runs the
loopback-only server; Host/Origin validation, the typed error envelope,
security headers and the compiled-server smoke test are covered by
`tests/integration/security.test.ts`, `tests/integration/static-assets.test.ts`
and `scripts/smoke-dist.mjs`, green in CI on Windows, Linux and macOS.
CSRF tokens and session cookies land with F1 (F0 has no mutation endpoints).
Browser/E2E runner decision: see ADR 0005.

## Context

We need a web framework for the Node.js/TypeScript service. The specification requires:

- Loopback HTTP binding
- Origin/Host validation
- CSRF protection
- Cookie-based sessions
- JSON schema validation
- Same-origin browser UI

## Decision

Use Fastify with TypeScript strict mode.

## Rationale

### Fastify Advantages

1. **Performance**: Fastest Node.js web framework (benchmarks consistently show 2x faster than Express)
2. **TypeScript First**: Built-in TypeScript support with excellent type inference
3. **Schema Validation**: Native JSON schema support (no need for external validation)
4. **Plugin Architecture**: Well-designed plugin system for extensibility
5. **Security**: Built-in support for security features (CORS, rate limiting, etc.)
6. **Maintenance**: Actively maintained, good release cycle
7. **Ecosystem**: Rich plugin ecosystem (@fastify/cookie, @fastify/static, etc.)

### Comparison with Alternatives

#### Express

- ✅ Mature, extensive ecosystem
- ❌ Slower performance
- ❌ No built-in TypeScript support
- ❌ Less structured plugin system
- ❌ Manual schema validation needed

#### Koa

- ✅ Modern, async/await support
- ✅ Good middleware design
- ❌ Smaller ecosystem than Fastify
- ❌ No built-in schema validation

#### Hapi

- ✅ Mature, enterprise-ready
- ❌ Slower development pace
- ❌ More complex configuration
- ❌ Less active community

## Implementation Plan

### Core Dependencies (final, as implemented)

```json
{
  "fastify": "^5.2.0",
  "@fastify/cookie": "^11.0.2",
  "@fastify/static": "^11.0.0",
  "pino": "^9.6.0",
  "pino-pretty": "^13.0.0",
  "zod": "^4.6.7"
}
```

Correction (F0 review-fix pass): `fastify-type-provider-json-schema` does
not exist and was never installed — an earlier draft of this ADR listed it
in error. Fastify's built-in JSON schema validation is used instead.
`@fastify/static` 8 → 11 and `zod` 3 → 4 clear production security
advisories (`npm audit --omit=dev` is gated green in CI).

### Security Configuration (final, as implemented)

- Host/Origin validation: `onRequest` hook in `src/server/index.ts`, with
  bracketed-IPv6-aware Host parsing in `src/server/loopback.ts`.
  Rejections use the typed error envelope (`src/server/errors.ts`: code,
  message, correlationId, retryable).
- Baseline security headers on every response: `X-Content-Type-Options:
nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP
  `default-src 'self'; frame-ancestors 'none'` (+ base-uri/object-src/form-action).
- Loopback-only binding; production config guards reject a non-loopback
  `HOST` and the default `SESSION_SECRET` (`src/server/config.ts`).
- Cookie plugin registered with the configured session secret; the CSRF
  token flow and session cookies land with F1.

### Session Management

- Opaque random tokens (32 bytes)
- HttpOnly, SameSite=Strict cookies
- Server-side hash storage
- 12h idle / 24h absolute expiry

## Validation Requirements (F0) — status

1. Origin/Host validation prevents cross-origin requests — **done**:
   `tests/integration/security.test.ts` (loopback + bracketed IPv6 Host
   accepted; external Host, malformed Host, cross-origin Origin and
   port-mismatch Origin rejected with the typed 403 envelope) plus the
   compiled-server smoke test (`scripts/smoke-dist.mjs`)
2. CSRF tokens required on all mutations — **F1 scope**: F0 has no
   mutation endpoints; the cookie plugin + secret are registered and ready
3. Session cookies work across browsers — **F1 scope** (session module)
4. Loopback binding refuses external connections — **done**: binds
   127.0.0.1 by default; production guard rejects non-loopback HOST;
   Host-header validation blocks rebinding attempts
5. JSON schema validation catches invalid requests — **partial**: response
   schemas are declared on both F0 endpoints; request-body validation
   arrives with F1 mutations

## Test Plan — status

`tests/integration/security.test.ts` exists (F0 review-fix pass) and covers:

- Host validation: loopback Host headers accepted (including bracketed
  IPv6); external Host rejected with a typed 403; malformed IPv6 brackets
  rejected; non-allowlisted 127.x addresses rejected (strict list)
- Origin validation: same-origin accepted (IPv4 + IPv6); cross-origin and
  different-port Origins rejected with a typed 403
- Error envelope: code, message, correlationId (fresh per response),
  retryable
- Baseline security headers on API and rejection responses

F1 additions (when mutations and sessions exist): CSRF token required on
POST and rejected when missing/invalid; HttpOnly + SameSite=Strict session
cookies; 12h idle / 24h absolute expiry.

## Consequences

### Positive

- High performance out of the box
- Excellent TypeScript support
- Built-in security features
- Active development and community
- Good documentation

### Negative

- Smaller ecosystem than Express (but growing)
- Steeper learning curve than Express
- Fewer third-party tutorials

## Next Steps

1. ~~Implement basic Fastify server in F0~~ Done
2. ~~Add security validation tests~~ Done (F0 review-fix pass; CSRF/session tests come with F1)
3. ~~Document loopback binding requirements~~ Done (config guards, this ADR, docs/dev/development.md)
4. Create session management module — F1
5. ~~Update this ADR with final configuration~~ Done (this revision)

## References

- [Fastify Documentation](https://fastify.dev/docs/latest/)
- [Fastify Security Best Practices](https://fastify.dev/docs/latest/Reference/security)
- [OWASP CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
