# ADR 0004: Web Framework Selection

## Status
Proposed - requires validation in F0 bootstrap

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

### Core Dependencies
```json
{
  "fastify": "^5.2.0",
  "@fastify/cookie": "^11.0.2",
  "@fastify/static": "^8.0.3",
  "fastify-type-provider-json-schema": "^1.0.0"
}
```

### Security Configuration
```typescript
// Origin validation
fastify.addHook('onRequest', async (request, reply) => {
  const origin = request.headers.origin;
  const host = request.headers.host;
  
  // Validate against loopback only
  if (!isLoopback(host)) {
    return reply.code(403).send({ error: 'Invalid host' });
  }
  
  // Validate origin matches host
  if (origin && origin !== `http://${host}`) {
    return reply.code(403).send({ error: 'Invalid origin' });
  }
});

// CSRF protection
fastify.register(cookie, {
  secret: process.env.SESSION_SECRET,
});
```

### Session Management
- Opaque random tokens (32 bytes)
- HttpOnly, SameSite=Strict cookies
- Server-side hash storage
- 12h idle / 24h absolute expiry

## Validation Requirements (F0)
1. Origin/Host validation prevents cross-origin requests
2. CSRF tokens required on all mutations
3. Session cookies work across browsers
4. Loopback binding refuses external connections
5. JSON schema validation catches invalid requests

## Test Plan
Create `tests/integration/security.test.ts`:

```typescript
describe('Security', () => {
  describe('Origin Validation', () => {
    it('accepts requests from loopback origin');
    it('rejects requests from external origin');
    it('rejects requests with invalid Host header');
  });
  
  describe('CSRF Protection', () => {
    it('requires CSRF token on POST');
    it('rejects requests without token');
    it('rejects requests with invalid token');
  });
  
  describe('Session Security', () => {
    it('sets HttpOnly cookie');
    it('sets SameSite=Strict');
    it('expires after 12h idle');
    it('expires after 24h absolute');
  });
});
```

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
1. Implement basic Fastify server in F0
2. Add security validation tests
3. Document loopback binding requirements
4. Create session management module
5. Update this ADR with final configuration

## References
- [Fastify Documentation](https://fastify.dev/docs/latest/)
- [Fastify Security Best Practices](https://fastify.dev/docs/latest/Reference/security)
- [OWASP CSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)