> **DRAFT — FOR BRENDEN SHAWN NECY'S REVIEW ONLY. NOT APPROVED. DO NOT PUBLISH.**
> Pi-compliant Terms of Service (merchant terms) draft prepared by DevWright Legal on December 21, 2026 (Nassau time). Sources: the PegPay deploy checkout at `/workspace/deploy-pegpay` (main `a0f9b90`, Dec 21, 2026), its legal routes `src/api/routes/legal.ts` (effective Dec 18, 2026), the refund pages (`public-pages.ts`: refunds recorded, manual Pi payout by merchant), and offline-receipt code stating no credit (M2) and no prepaid balances (M3).
> Markers: `[BRENDEN TO CONFIRM: ...]` = a business or corporate fact we could not verify and did not guess. `[ATTORNEY REVIEW REQUIRED: ...]` = needs review by a licensed attorney (Bahamas counsel where noted). Remove every marker before publication.
> Official Pi Network sources relied on: Mainnet Listing Requirements (https://pi-apps.github.io/community-developer-guide/docs/gettingStarted/mainnetListingRequirements/), PI Trademark Usage Guidelines (https://minepi.com/pi-trademark-guidelines/), Pi App Studio Community Guidelines (https://minepi.com/appstudio_community_guidelines/), Child Safety Standards & CSAE Compliance Policy (https://minepi.com/safety/youth-safety/), Pi Network Developer Terms of Use (Jan 9, 2023; text as reproduced at https://www.reddit.com/r/PiNetworkNews/comments/10h0s0e/pi_network_developer_terms_of_use/), and the Pi Network Terms of Service (last updated Feb 19, 2025; https://socialchain.app/tos).

# Terms of Service — PegPay

**Effective date:** [BRENDEN TO CONFIRM: effective date]
**Version:** Pi-compliant draft 1.0

## 1. Who we are

1.1 **PegPay** ("**we**", "**us**") is a USD-pegged Pi Network payment gateway operated by DevWright Labs [BRENDEN TO CONFIRM: legal entity name and registered address]. PegPay was formerly called Pi Gateway / PiPeg.

1.2 These Terms of Service ("**Terms**") govern merchants' and developers' access to and use of PegPay, including merchant accounts, API keys, quotes, charges, webhooks, the dashboard, POS receipts, refunds, and the Pro plan. By creating a merchant account, generating API keys, or integrating the PegPay API, you agree to these Terms.

1.3 **Not affiliated with Pi Network.** PegPay is an independent product of DevWright Labs. It is not owned, operated, endorsed, or sponsored by Pi Community Company or SocialChain Inc. "Pi", "Pi Network" and the Pi logo are trademarks of PI Community Company; we use them only to say that PegPay works with the Pi Network, as the PI Trademark Usage Guidelines allow.

## 2. The service

2.1 PegPay provides REST APIs and developer tools for locking short-lived USD-to-Pi price quotes, creating and verifying Pi Network payment charges, delivering signed webhooks, issuing offline-verifiable POS receipts, and recording refunds. You are responsible for your integration, your end-user checkout experience, your goods and services, and compliance with applicable laws and Pi Network developer policies.

2.2 Merchant sign-in uses Pi Authentication only.

2.3 **Settlement and custody.** Charges are settled on the Pi Network according to Pi Network verification rules. The current PegPay Terms state that DevWright Labs does not take custody of customer Pi funds and is not a bank, money transmitter, or escrow agent. The offline-receipt code states that PegPay creates no credit and no prepaid balances. [BRENDEN TO CONFIRM: that customer Pi always settles directly to the merchant's wallet and never passes through a PegPay-controlled wallet, including for fees.] [ATTORNEY REVIEW REQUIRED: if PegPay ever receives, holds, converts, or forwards Pi or stored value for merchants or buyers, it may be a payment service or digital-asset business under the Bahamas Digital Assets and Registered Exchanges Act, 2024 (DARE Act), or a money transmitter elsewhere. Any prepaid stored-value (M3) feature would add e-money exposure. Licensed Bahamas attorney review required.]

## 3. Accounts and API key security

3.1 You may register a merchant account through self-serve onboarding and receive API keys. You are responsible for safeguarding secret API keys, session tokens, and account access, and for all activity under your account. Never embed secret keys in client-side code or public repositories. Rotate or revoke compromised keys immediately.

3.2 You must be at least **18 years old** and authorized to act for the business you register. [BRENDEN TO CONFIRM: whether merchant KYB/verification is required.]

## 4. Pricing, fees and quotes

4.1 Quotes convert USD amounts into Pi using live external market feeds plus a default **2% quote volatility buffer**, and expire after the stated time (default 90 seconds). If all live price feeds are unavailable, PegPay returns an error rather than guessing a rate.

4.2 **Platform usage fee:** 1% per completed charge. [BRENDEN TO CONFIRM: how the 1% fee is collected.]

4.3 **Pro plan:** $14.99 USD value per month, billed in Pi at the live median rate. [BRENDEN TO CONFIRM: Pro plan renewal method and refund treatment under the 7-day first-plan refund standard.]

## 5. Refunds and disputes

5.1 Merchants are responsible for setting and honoring refund policies with their customers and for resolving disputes with their buyers.

5.2 PegPay provides full and partial refund APIs and dashboard controls that **record** refunds, update charge status, send webhooks, and keep an audit trail. Pi Network payments settle directly between wallets, so PegPay records each refund and does not move Pi automatically; the merchant makes the Pi payout. [BRENDEN TO CONFIRM: refund payout process shown to merchants.]

## 6. Prohibited Content, Apps, Goods & Conduct

**PegPay enforces all Pi Network rules and Ecosystem guidelines, including the Pi Network Terms of Service, the Pi Network Developer Terms of Use, the Pi App Studio Community Guidelines, the Pi Trademark Usage Guidelines, the Mainnet Listing Requirements, and Pi Network's Child Safety Standards & CSAE Compliance Policy. Anything those rules prohibit is prohibited on PegPay, even if it is not listed below. You may not use PegPay to accept, process, record, or facilitate payments for any prohibited goods, services, apps, or activities.**

6.1 **Prohibited merchant activity includes payments for:**
- **Illegal goods or services** of any kind, or any unlawful transaction.
- **Drugs and controlled substances**, including illegal drugs and unlawfully sold prescription medicines.
- **Guns, firearms, firearm parts, ammunition, explosives, and other weapons.**
- **Malicious apps or software**, including malware, ransomware, spyware, wallet drainers, phishing kits, hacking tools or services, and stolen credentials or accounts.
- **Stolen, counterfeit, or pirated goods**, and goods that infringe intellectual property.
- **Child sexual abuse material or any sexual exploitation of minors (CSAE).** PegPay has **zero tolerance** for CSAE.
- Human trafficking, sexual services, or exploitation.
- **Gambling, betting, or lottery services involving Pi**, directly or indirectly.
- Fraudulent investment schemes, Ponzi schemes, fake giveaways, and misrepresentation of the value of Pi.
- **Money laundering, terrorist financing, or sanctions evasion.**
- **Unauthorized sale or transfer of Pi, Pi accounts, or KYC-verified accounts.**
- Sale of personal data or identity documents.

6.2 **Prohibited conduct includes:**
- Phishing, fraud, deceptive checkout pages, or misrepresenting your business or what buyers receive.
- Asking anyone for Pi login credentials, wallet passphrases, seed phrases, or private keys.
- Impersonating Pi Network, the Pi Core Team, or PegPay, or using "Pi" or the Pi logo to suggest official endorsement.
- Redirecting buyers deceptively to external sites, or using PegPay to funnel users out of the Pi ecosystem in violation of Pi listing rules.
- Accepting non-Pi tokens or fiat through the Pi app checkout in violation of Pi's Pi-only transaction rule.
- Bypassing rate limits, credential stuffing, probing or attacking PegPay or Pi Network systems, or sharing API keys with prohibited businesses.

6.3 **Enforcement.** We may suspend or terminate merchant accounts, revoke API keys, and withhold services where a merchant violates these Terms or threatens platform security, and we may report illegal activity to law enforcement or Pi Network.

6.4 **Reporting.** Report misuse of PegPay to [BRENDEN TO CONFIRM: abuse contact; current legal pages list support@devwrightlabs.io].

## 7. Availability and disclaimers

7.1 PegPay is provided "as is" and "as available". We do not guarantee uninterrupted service or the availability of Pi Network APIs or market price providers. Pi is volatile; the quote buffer reduces but does not remove price risk.

## 8. Limitation of liability

8.1 To the maximum extent permitted by law, DevWright Labs is not liable for indirect, incidental, or consequential damages arising from use of the service. [ATTORNEY REVIEW REQUIRED: liability cap.]

## 9. Indemnity

9.1 You will indemnify DevWright Labs against claims arising from your business, your customers' transactions, or your breach of these Terms, to the extent permitted by law. [ATTORNEY REVIEW REQUIRED]

## 10. Changes

10.1 We may update these Terms and will revise the effective date.

## 11. Governing law

11.1 [ATTORNEY REVIEW REQUIRED: governing law and dispute resolution.]

## 12. Contact

12.1 [BRENDEN TO CONFIRM: official contact email; current legal pages list support@devwrightlabs.io.]
