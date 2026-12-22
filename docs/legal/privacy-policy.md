> **DRAFT — FOR BRENDEN SHAWN NECY'S REVIEW ONLY. NOT APPROVED. DO NOT PUBLISH.**
> Pi-compliant Privacy Policy draft prepared by DevWright Legal on December 21, 2026 (Nassau time). Sources: the PegPay deploy checkout at `/workspace/deploy-pegpay`, its privacy text in `src/api/routes/legal.ts` (merchant Pi UID/username, hashed API keys, quote/charge/refund/webhook/audit records, `pipeg_token` local storage, Pi Network APIs, market price providers, merchant webhooks).
> Markers: `[BRENDEN TO CONFIRM: ...]` = a business or corporate fact we could not verify and did not guess. `[ATTORNEY REVIEW REQUIRED: ...]` = needs review by a licensed attorney (Bahamas counsel where noted). Remove every marker before publication.
> Official Pi Network sources relied on: Mainnet Listing Requirements (https://pi-apps.github.io/community-developer-guide/docs/gettingStarted/mainnetListingRequirements/), PI Trademark Usage Guidelines (https://minepi.com/pi-trademark-guidelines/), Pi App Studio Community Guidelines (https://minepi.com/appstudio_community_guidelines/), Child Safety Standards & CSAE Compliance Policy (https://minepi.com/safety/youth-safety/), Pi Network Developer Terms of Use (Jan 9, 2023; text as reproduced at https://www.reddit.com/r/PiNetworkNews/comments/10h0s0e/pi_network_developer_terms_of_use/), and the Pi Network Terms of Service (last updated Feb 19, 2025; https://socialchain.app/tos).

# Privacy Policy — PegPay

**Effective date:** [BRENDEN TO CONFIRM: effective date]
**Version:** Pi-compliant draft 1.0

## 1. Who we are

1.1 **PegPay** is a USD-pegged Pi Network payment gateway operated by DevWright Labs [BRENDEN TO CONFIRM: legal entity name and registered address]. PegPay is independent of Pi Network. This policy explains how PegPay collects, uses, retains, and protects information.

1.2 **Data minimization.** In line with Pi Network's Mainnet Listing Requirements, merchant sign-in uses Pi Authentication only; no email address or login secret is collected for sign-in.

## 2. Information we collect

- **Merchant account data:** business name and the Pi UID / Pi username returned by Pi Authentication when you sign in.
- **API and transaction metadata:** hashed API keys (SHA-256; raw secret keys are not stored in plain text), quote rates, charge amounts in USD and Pi, Pi payment identifiers, refund records, webhook delivery logs, and audit logs.
- **Payer information:** Pi payment identifiers and amounts associated with charges. [BRENDEN TO CONFIRM: whether any buyer Pi username or other buyer data is stored.]
- **Operational and security data:** request IDs, rate-limit counters (which may include IP address), and HTTP access logs used to prevent abuse and diagnose errors.

## 3. How we use information

3.1 To authenticate merchants, generate and verify API keys, compute USD-pegged Pi quotes, process charge and refund records, deliver signed webhooks, enforce rate limits, detect prohibited or abusive use, and maintain auditability and security. We do not sell merchant or customer data.

## 4. Cookies, local storage and sessions

4.1 The PegPay dashboard stores your session token (`pipeg_token`) in browser local storage to keep you signed in. Sessions expire and can be ended with Sign Out. We do not use third-party advertising trackers or behavioral ad cookies.

## 5. Who we share information with

- **Pi Network APIs**, to verify Pi identities and payments.
- **Market price providers** (for example Gate.io, OKX, Bitget, or CoinGecko), which receive requests for public Pi/USD rates, not your personal data. [BRENDEN TO CONFIRM: current price providers.]
- **Merchant-configured webhook endpoints**, which receive signed payment and refund events.
- **Infrastructure providers** that host PegPay. [BRENDEN TO CONFIRM: production providers.]
- **Authorities**, where required by law.

## 6. Retention and security

6.1 API keys are stored as SHA-256 hashes. Transaction, refund, and audit records are kept as needed for merchant accounting, dispute resolution, security, and legal obligations. [BRENDEN TO CONFIRM: retention periods.]

## 7. International transfers

7.1 Providers may process data outside your country. [ATTORNEY REVIEW REQUIRED: cross-border transfer rules.]

## 8. Your rights

8.1 You may request account deletion or a data export by contacting us.

## 9. Children

9.1 PegPay is intended for merchants aged 18 or over.

## 10. Changes

10.1 We may update this policy and will revise the effective date.

## 11. Contact

11.1 [BRENDEN TO CONFIRM: official privacy contact; earlier pages referenced privacy@devwrightlabs.io.]
