import { Router } from 'express';

const router = Router();

const EFFECTIVE_DATE = 'December 18, 2026';

function renderLegalHtml(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Pi Gateway (DevWright Labs)</title>
</head>
<body>
  <header>
    <nav>
      <a href="/">Pi Gateway Home</a> |
      <a href="/terms">Terms of Service</a> |
      <a href="/privacy">Privacy Policy</a>
    </nav>
  </header>
  <main>
    ${bodyHtml}
  </main>
  <footer>
    <p>Pi Gateway by DevWright Labs. Effective ${EFFECTIVE_DATE}.</p>
    <p><a href="/terms">Terms of Service</a> | <a href="/privacy">Privacy Policy</a> | <a href="/">Back to Portal</a></p>
  </footer>
</body>
</html>`;
}

const TERMS_HTML = `
<h1>Terms of Service</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>These Terms of Service ("Terms") govern your access to and use of Pi Gateway (also known as PiPeg), a USD-pegged Pi Network payment gateway operated by DevWright Labs ("DevWright Labs", "we", "us"). By creating a merchant account, generating API keys, or integrating the Pi Gateway API, you agree to these Terms.</p>

<section>
  <h2>1. Merchant Gateway Usage</h2>
  <p>Pi Gateway provides REST APIs and developer tooling for locking short-lived USD-to-Pi price quotes, creating and verifying Pi Network payment charges, delivering signed webhooks, and issuing refunds. You are responsible for your integration, your end-user checkout experience, and compliance with all applicable laws and Pi Network developer policies.</p>
</section>

<section>
  <h2>2. Account Registration &amp; API Key Security</h2>
  <p>You may register a merchant account via self-serve onboarding. Upon registration, you receive test API keys (<code>pk_test_...</code> and <code>sk_test_...</code>). You are solely responsible for safeguarding your secret API keys (<code>sk_*</code>), session tokens, and account credentials. Never embed secret keys in client-side code or public repositories. If you suspect a key has been compromised, rotate or revoke it immediately through the developer dashboard.</p>
</section>

<section>
  <h2>3. Pi Payment Processing, Pricing, Fees &amp; Volatility Buffer</h2>
  <p>Price quotes convert USD amounts into Pi using live external market feeds plus a <strong>2% quote volatility buffer</strong> (default) and expire after the stated TTL (default 90 seconds). If all live market price feeds are unavailable, Pi Gateway fails closed and returns HTTP 503 rather than guessing a rate.</p>
  <ul>
    <li><strong>Platform Usage Fee:</strong> 1% per completed charge.</li>
    <li><strong>Pro Plan Subscription:</strong> $9.99/month (payable in Pi at the live quote rate).</li>
    <li><strong>Quote Volatility Buffer:</strong> 2% buffer applied to live Pi/USD exchange quotes.</li>
  </ul>
  <p>Charges are settled directly on the Pi Network according to Pi Network verification rules. DevWright Labs does not take custody of customer Pi funds and is not a bank, money transmitter, or escrow agent.</p>
</section>

<section>
  <h2>4. Refunds &amp; Disputes</h2>
  <p>Merchants are solely responsible for setting and honoring refund policies with their customers. Pi Gateway provides full and partial refund APIs (<code>POST /v1/charges/:id/refund</code>) and dashboard controls to record refunds, update charge status (<code>partially_refunded</code> or <code>refunded</code>), emit <code>charge.refunded</code> webhooks, and maintain an audit trail. Merchants must resolve customer disputes directly with their buyers.</p>
</section>

<section>
  <h2>5. Acceptable Use</h2>
  <p>You agree not to use Pi Gateway for unlawful transactions, fraud, money laundering, sanctions evasion, abusive rate-limit bypassing, credential stuffing, or unauthorized access attempts. We may suspend or terminate merchant accounts that violate these Terms or threaten platform stability.</p>
</section>

<section>
  <h2>6. Service Availability &amp; Disclaimers</h2>
  <p>Pi Gateway is provided "as is" and "as available" without warranties of any kind. We do not guarantee uninterrupted uptime of third-party services including Pi Network APIs or market price providers. To the maximum extent permitted by law, DevWright Labs is not liable for indirect, incidental, or consequential damages arising from your use of the service.</p>
</section>

<section>
  <h2>7. Contact</h2>
  <p>Questions about these Terms may be directed to DevWright Labs at <a href="mailto:support@devwrightlabs.io">support@devwrightlabs.io</a>.</p>
</section>
`;

const PRIVACY_HTML = `
<h1>Privacy Policy</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>This Privacy Policy explains how DevWright Labs ("we", "us") collects, uses, retains, and protects information when you use Pi Gateway (PiPeg).</p>

<section>
  <h2>1. Information We Collect</h2>
  <ul>
    <li><strong>Merchant Account Data:</strong> Business name and Pi uid / Pi username returned by the Pi App Studio Pi Auth exchange when you sign in with Pi. Merchant sign-in is Pi Auth only; no email address or password is collected.</li>
    <li><strong>API &amp; Transaction Metadata:</strong> Hashed API keys (SHA-256; raw secret keys are never stored in plaintext), quote rates, charge amounts (USD and Pi), Pi payment identifiers, refund records, webhook delivery logs, and audit logs.</li>
    <li><strong>Operational &amp; Security Data:</strong> Request IDs, rate-limit counters, and basic HTTP access logs used to prevent abuse and diagnose errors.</li>
  </ul>
</section>

<section>
  <h2>2. How We Use Information</h2>
  <p>We use collected information solely to authenticate merchants, generate and verify API keys, compute USD-pegged Pi quotes, process charge and refund records, deliver signed webhooks, enforce rate limits, and maintain auditability and platform security. We do not sell merchant or customer data.</p>
</section>

<section>
  <h2>3. Cookies, Local Storage &amp; Sessions</h2>
  <p>The Pi Gateway developer portal stores your dashboard session token (<code>pipeg_token</code>) in browser local storage to keep you signed in across page loads. Sessions expire automatically and can be invalidated at any time via Sign Out (<code>POST /v1/auth/signout</code>). We do not use third-party advertising trackers or behavioral ad cookies.</p>
</section>

<section>
  <h2>4. Data Sharing &amp; Third-Party Services</h2>
  <p>We interact with third-party providers only as required to operate the gateway: Pi Network APIs (to verify Pi identities and payments), market price providers such as CoinGecko (to fetch public Pi/USD rates), and merchant-configured webhook endpoints (to deliver signed payment and refund events).</p>
</section>

<section>
  <h2>5. Data Retention &amp; Security</h2>
  <p>Passwords are hashed with Node.js <code>scrypt</code> and unique per-user random salts. API keys are stored as SHA-256 hashes. Transaction, refund, and audit records are retained as needed for merchant accounting, dispute resolution, and security compliance. You may request account deletion or data export by contacting us.</p>
</section>

<section>
  <h2>6. Contact</h2>
  <p>For privacy inquiries, data access, or deletion requests, contact DevWright Labs at <a href="mailto:privacy@devwrightlabs.io">privacy@devwrightlabs.io</a>.</p>
</section>
`;

router.get('/terms', (_req, res) => {
  res.status(200).type('html').send(renderLegalHtml('Terms of Service', TERMS_HTML));
});

router.get('/privacy', (_req, res) => {
  res.status(200).type('html').send(renderLegalHtml('Privacy Policy', PRIVACY_HTML));
});

export { router as legalRouter };
