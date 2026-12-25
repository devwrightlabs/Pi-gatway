import { Router } from 'express';
import { renderPublicShell } from './public-pages';

const router = Router();

const EFFECTIVE_DATE = 'December 18, 2026';

function renderLegalHtml(title: string, bodyHtml: string, currentPath: string): string {
  return renderPublicShell(title, bodyHtml, undefined, undefined, currentPath);
}

const TERMS_HTML = `
<h1>Terms of Service</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>These Terms of Service ("Terms") govern your access to and use of PegPay, a USD-pegged Pi Network payment gateway operated by DevWright Labs ("DevWright Labs", "we", "us"). By creating a merchant account, generating API keys, or integrating the PegPay API, you agree to these Terms.</p>

<section>
  <h2>1. Merchant Gateway Usage</h2>
  <p>PegPay provides REST APIs and developer tooling for locking short-lived USD-to-Pi price quotes, creating and verifying Pi Network payment charges, delivering signed webhooks, and issuing refunds. You are responsible for your integration, your end-user checkout experience, and compliance with all applicable laws and Pi Network developer policies.</p>
</section>

<section>
  <h2>2. Account Registration &amp; API Key Security</h2>
  <p>You may register a merchant account via self-serve onboarding. Upon registration, you receive test API keys (<code>pk_test_...</code> and <code>sk_test_...</code>). You are solely responsible for safeguarding your secret API keys (<code>sk_*</code>), session tokens, and account credentials. Never embed secret keys in client-side code or public repositories. If you suspect a key has been compromised, rotate or revoke it immediately through the developer dashboard.</p>
</section>

<section>
  <h2>3. Pi Payment Processing, Pricing, Fees &amp; Volatility Buffer</h2>
  <p>Price quotes convert USD amounts into Pi using live external market feeds plus a <strong>2% quote volatility buffer</strong> (default) and expire after the stated TTL (default 90 seconds). If all live market price feeds are unavailable, PegPay fails closed and returns HTTP 503 rather than guessing a rate.</p>
  <ul>
    <li><strong>Pure SaaS Pricing (0% Transaction Fee):</strong> Starter is Free (up to 25 Live checkouts/mo), Pro is $14.99/mo ($14.99 USD value · paid in Pi), and Studio is $49/mo. PegPay charges 0% per-transaction cut — funds settle directly from customer Pi Wallet to your Pi Developer Portal app wallet.</li>
    <li><strong>Pro Plan Subscription:</strong> <span data-pro-pi>$14.99 value in Pi / mo</span> — $14.99 USD value · paid in Pi. Billed in Pi at the live median rate, not as a USD charge.</li>
    <li><strong>Quote Volatility Buffer:</strong> 2% buffer applied to live Pi/USD exchange quotes.</li>
  </ul>
  <p>Charges are settled directly on the Pi Network according to Pi Network verification rules. DevWright Labs does not take custody of customer Pi funds and is not a bank, money transmitter, or escrow agent.</p>
</section>

<section>
  <h2>4. Refunds &amp; Disputes</h2>
  <p>Merchants are solely responsible for setting and honoring refund policies with their customers. PegPay provides full and partial refund APIs (<code>POST /v1/charges/:id/refund</code>) and dashboard controls to record refunds, update charge status (<code>partially_refunded</code> or <code>refunded</code>), emit <code>charge.refunded</code> webhooks, and maintain an audit trail. Merchants must resolve customer disputes directly with their buyers.</p>
</section>

<section>
  <h2>5. Acceptable Use</h2>
  <p>You agree not to use PegPay for unlawful transactions, fraud, money laundering, sanctions evasion, abusive rate-limit bypassing, credential stuffing, or unauthorized access attempts. We may suspend or terminate merchant accounts that violate these Terms or threaten platform stability.</p>
</section>

<section>
  <h2>6. Service Availability &amp; Disclaimers</h2>
  <p>PegPay is provided "as is" and "as available" without warranties of any kind. We do not guarantee uninterrupted uptime of third-party services including Pi Network APIs or market price providers. To the maximum extent permitted by law, DevWright Labs is not liable for indirect, incidental, or consequential damages arising from your use of the service.</p>
</section>

<section>
  <h2>7. Contact</h2>
  <p>Questions about these Terms may be directed to DevWright Labs at <a href="mailto:support@devwrightlabs.io">support@devwrightlabs.io</a>.</p>
</section>
<script src="/pro-plan-price.js" defer></script>
`;

const PRIVACY_HTML = `
<h1>Privacy Policy</h1>
<p><strong>Effective Date:</strong> ${EFFECTIVE_DATE}</p>
<p>This Privacy Policy explains how DevWright Labs ("we", "us") collects, uses, retains, and protects information when you use PegPay.</p>

<section>
  <h2>1. Information We Collect</h2>
  <ul>
    <li><strong>Merchant Account Data:</strong> Business name and Pi uid / Pi username returned by the Pi App Studio Pi Auth exchange when you sign in with Pi. Merchant sign-in is Pi Auth only; no email address or login secret is collected.</li>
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
  <p>The PegPay developer portal stores your dashboard session token (<code>pipeg_token</code>) in browser local storage to keep you signed in across page loads. Sessions expire automatically and can be invalidated at any time via Sign Out (<code>POST /v1/auth/signout</code>). We do not use third-party advertising trackers or behavioral ad cookies.</p>
</section>

<section>
  <h2>4. Data Sharing &amp; Third-Party Services</h2>
  <p>We interact with third-party providers only as required to operate the gateway: Pi Network APIs (to verify Pi identities and payments), market price providers such as CoinGecko (to fetch public Pi/USD rates), and merchant-configured webhook endpoints (to deliver signed payment and refund events).</p>
</section>

<section>
  <h2>5. Data Retention &amp; Security</h2>
  <p>Sign-in uses Pi Auth only; PegPay never stores login credentials. API keys are stored as SHA-256 hashes. Transaction, refund, and audit records are retained as needed for merchant accounting, dispute resolution, and security compliance. You may request account deletion or data export by contacting us.</p>
</section>

<section>
  <h2>6. Contact</h2>
  <p>For privacy inquiries, data access, or deletion requests, contact DevWright Labs at <a href="mailto:privacy@devwrightlabs.io">privacy@devwrightlabs.io</a>.</p>
</section>
`;

router.get('/terms', (_req, res) => {
  res.status(200).type('html').send(renderLegalHtml('Terms of Service', TERMS_HTML, '/terms'));
});

router.get('/privacy', (_req, res) => {
  res.status(200).type('html').send(renderLegalHtml('Privacy Policy', PRIVACY_HTML, '/privacy'));
});

export { router as legalRouter };
