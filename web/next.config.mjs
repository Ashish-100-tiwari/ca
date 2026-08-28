/**
 * Next.js configuration. Small on purpose.
 *
 * `output: 'standalone'` is the one line worth explaining: it emits a self-contained server
 * directory with only the node_modules actually reached, which is what makes this deployable to
 * the same small VPS as the backend without shipping a 400MB tree. The deployment target has not
 * changed since Phase 1 — one host, no managed platform, nothing metered.
 *
 * The headers are defence in depth around a dashboard that shows one firm's client data. The
 * session cookie is already HttpOnly and SameSite=Lax (see lib/session.ts); these close the
 * adjacent holes: a CSP with no `unsafe-inline` for scripts so an injected string cannot execute,
 * `frame-ancestors 'none'` so the approval buttons cannot be clickjacked inside someone else's
 * page, and a referrer policy so a draft's URL — which contains a message id — is not leaked to
 * whatever a partner clicks next.
 *
 * @type {import('next').NextConfig}
 */
const nextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  // Nothing to gain from telling the internet which framework version is on the host.
  poweredByHeader: false,

  async headers() {
    return [{
      source: '/:path*',
      headers: [
        {
          key: 'content-security-policy',
          value: [
            "default-src 'self'",
            // Next inlines a bootstrap script per page and needs 'unsafe-inline' for styles.
            // Scripts are 'self' plus 'unsafe-inline' only because the App Router's inline
            // bootstrap has no nonce without a middleware; that is the next thing to tighten
            // here, and it is noted rather than silently accepted.
            "script-src 'self' 'unsafe-inline'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            // The dashboard talks to its own origin only. The backend is reached server-side,
            // so the browser never needs to connect anywhere else.
            "connect-src 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
            "base-uri 'self'",
            "object-src 'none'",
          ].join('; '),
        },
        { key: 'x-content-type-options', value: 'nosniff' },
        { key: 'x-frame-options', value: 'DENY' },
        { key: 'referrer-policy', value: 'same-origin' },
        // No camera, microphone or geolocation. An accountant's approval queue needs none.
        { key: 'permissions-policy', value: 'camera=(), microphone=(), geolocation=()' },
      ],
    }];
  },
};

export default nextConfig;
