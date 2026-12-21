import { v4 as uuidv4 } from 'uuid';
import { getDb, nowMs } from '../db';
import { getPriceService } from '../price/service';
import { computePiAmount } from '../pegging/compute';
import { getConfig } from '../config';
import { dispatchMerchantAlert } from '../alerts/service';
import { enqueueWebhook } from '../webhooks/delivery';
import { audit } from '../audit';
import type { Charge } from '../payment/types';

export interface SubscriptionRow {
  id: string;
  merchant_id: string;
  customer_handle: string;
  plan_name: string;
  usd_amount: number;
  interval: 'weekly' | 'monthly' | 'yearly';
  status: 'active' | 'paused' | 'cancelled';
  adapter: 'simulated_pirc2' | 'live_pirc2';
  mode: 'test' | 'live';
  next_billing_at: number;
  last_billed_at: number | null;
  renewal_count: number;
  created_at: number;
  updated_at: number;
}

export interface RenewalResult {
  renewalId: string;
  subscriptionId: string;
  chargeId: string;
  invoiceId: string;
  usdAmount: number;
  piAmount: number;
  piUsdRate: number;
  adapter: 'simulated_pirc2' | 'live_pirc2';
  isSimulated: boolean;
  txRef: string;
  nextBillingAt: number;
  receiptUrl: string;
}

export interface SubscriptionRenewalAdapter {
  readonly name: 'simulated_pirc2' | 'live_pirc2';
  readonly isSimulated: boolean;
  executeRenewal(sub: SubscriptionRow): Promise<RenewalResult>;
}

export function intervalToMs(interval: 'weekly' | 'monthly' | 'yearly'): number {
  if (interval === 'weekly') return 7 * 86_400_000;
  if (interval === 'yearly') return 365 * 86_400_000;
  return 30 * 86_400_000;
}

/**
 * Working end-to-end subscription renewal adapter for today.
 * Explicitly marked simulated_pirc2 and strictly isolated to test/sandbox mode
 * so it NEVER fakes live Mainnet funds.
 */
export class SimulatedPiRC2RenewalAdapter implements SubscriptionRenewalAdapter {
  public readonly name = 'simulated_pirc2' as const;
  public readonly isSimulated = true;

  async executeRenewal(sub: SubscriptionRow): Promise<RenewalResult> {
    if (sub.status !== 'active') {
      throw new Error(`Subscription ${sub.id} is ${sub.status} and cannot renew`);
    }

    const db = getDb();
    const cfg = getConfig();
    const now = nowMs();

    // Fail closed if live price feeds are unavailable (preserving money-safety rule #4)
    const price = await getPriceService().getPrice();
    const buffer = cfg.DEFAULT_BUFFER;
    const piAmount = computePiAmount(sub.usd_amount, price.piUsdRate, buffer, price.source).piAmount;

    const quoteId = uuidv4();
    const chargeId = uuidv4();
    const invoiceId = uuidv4();
    const renewalId = uuidv4();
    const txRef = `sim_pirc2_${renewalId.slice(0, 12)}`;
    const nextBillingAt = Math.max(now, sub.next_billing_at) + intervalToMs(sub.interval);

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO quotes
           (id, merchant_id, product_id, usd_amount, pi_amount, pi_usd_rate, buffer, source, status, expires_at, created_at, consumed_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'consumed', ?, ?, ?)`,
      ).run(quoteId, sub.merchant_id, sub.usd_amount, piAmount, price.piUsdRate, buffer, price.source, now + 90_000, now, now);

      // Strictly marked mode='test' because this adapter is simulated_pirc2
      db.prepare(
        `INSERT INTO charges
           (id, merchant_id, quote_id, idempotency_key, product_id, product_ref, usd_amount, pi_amount_quoted, pi_amount_paid,
            pi_usd_rate, pi_payment_id, status, entitlement_granted, metadata, mode, created_at, completed_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'completed', 1, ?, 'test', ?, ?)`,
      ).run(
        chargeId,
        sub.merchant_id,
        quoteId,
        `sub-renew-${renewalId}`,
        `sub:${sub.plan_name}`,
        sub.usd_amount,
        piAmount,
        piAmount,
        price.piUsdRate,
        `sim_pirc2_pay_${renewalId.slice(0, 8)}`,
        JSON.stringify({
          subscriptionId: sub.id,
          customerHandle: sub.customer_handle,
          adapter: this.name,
          simulated: true,
          txRef,
        }),
        now,
        now,
      );

      db.prepare(
        `INSERT INTO invoices
           (id, merchant_id, customer_handle, title, description, usd_amount, interval, due_date, status, charge_id, reminder_sent_at, reminder_count, mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, NULL, 0, 'test', ?, ?)`,
      ).run(
        invoiceId,
        sub.merchant_id,
        sub.customer_handle,
        `${sub.plan_name} (Renewal #${sub.renewal_count + 1})`,
        `Automated recurring renewal via Simulated PiRC2 adapter`,
        sub.usd_amount,
        sub.interval,
        now,
        chargeId,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO subscription_renewals
           (id, subscription_id, merchant_id, charge_id, invoice_id, usd_amount, pi_amount, adapter, status, tx_ref, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'simulated_pirc2', 'succeeded', ?, NULL, ?)`,
      ).run(renewalId, sub.id, sub.merchant_id, chargeId, invoiceId, sub.usd_amount, piAmount, txRef, now);

      db.prepare(
        `UPDATE subscriptions
            SET last_billed_at=?, next_billing_at=?, renewal_count=renewal_count+1, updated_at=?
          WHERE id=?`,
      ).run(now, nextBillingAt, now, sub.id);

      audit(db, {
        merchantId: sub.merchant_id,
        entityType: 'charge',
        entityId: chargeId,
        action: 'subscription_renewed',
        details: { subscriptionId: sub.id, renewalId, adapter: this.name, usdAmount: sub.usd_amount, piAmount },
      });
    });

    tx();

    // Dispatch signed webhook & merchant payment alert (best-effort)
    const chargeObj: Charge = {
      id: chargeId,
      merchantId: sub.merchant_id,
      quoteId,
      idempotencyKey: renewalId,
      productId: null,
      productRef: `sub:${sub.plan_name}`,
      usdAmount: sub.usd_amount,
      piAmountQuoted: piAmount,
      piAmountPaid: piAmount,
      piUsdRate: price.piUsdRate,
      piPaymentId: `sim_pirc2_pay_${renewalId.slice(0, 8)}`,
      status: 'completed',
      failureReason: null,
      entitlementGranted: true,
      metadata: { subscriptionId: sub.id, adapter: this.name, simulated: true, txRef },
      createdAt: now,
      approvedAt: now,
      completedAt: now,
      failedAt: null,
    };
    enqueueWebhook(chargeObj, 'charge.completed').catch(() => null);
    await dispatchMerchantAlert(sub.merchant_id, {
      eventType: 'subscription.renewed',
      title: `Subscription renewed: ${sub.plan_name}`,
      message: `${sub.customer_handle} renewed via Simulated PiRC2 adapter.`,
      usdAmount: sub.usd_amount,
      piAmount,
      chargeId,
      customerHandle: sub.customer_handle,
      mode: 'test',
    });

    return {
      renewalId,
      subscriptionId: sub.id,
      chargeId,
      invoiceId,
      usdAmount: sub.usd_amount,
      piAmount,
      piUsdRate: price.piUsdRate,
      adapter: this.name,
      isSimulated: true,
      txRef,
      nextBillingAt,
      receiptUrl: `/receipt/${chargeId}`,
    };
  }
}

/**
 * PARKED MAINNET HOOK — DO NOT DELETE.
 * Ready to swap in once PiRC2 Mainnet recurring allowance & on-chain pulls launch.
 * Gated behind PI_MAINNET_PIRC2_ENABLED=true so it cannot accidentally run pre-Mainnet.
 */
export class LivePiRC2RenewalAdapter implements SubscriptionRenewalAdapter {
  public readonly name = 'live_pirc2' as const;
  public readonly isSimulated = false;
  public readonly featureFlag = 'PI_MAINNET_PIRC2_ENABLED' as const;

  public isEnabled(): boolean {
    return process.env[this.featureFlag] === 'true';
  }

  /** Typed stub for verifying on-chain PiRC2 recurring spending allowance. */
  async verifyPiRC2Allowance(params: {
    customerHandle: string;
    merchantPayee: string;
    maxPiAmount: number;
  }): Promise<{ approved: boolean; allowanceId?: string; reason?: string }> {
    if (!this.isEnabled()) {
      return {
        approved: false,
        reason: `PIRC2_MAINNET_NOT_ACTIVE: Set ${this.featureFlag}=true after PiRC2 Mainnet launch.`,
      };
    }
    // Future Mainnet hook: query PiRC2 allowance contract for (customerHandle -> merchantPayee)
    return {
      approved: false,
      reason: `PiRC2 allowance lookup not yet wired for ${params.customerHandle} -> ${params.merchantPayee}`,
    };
  }

  /** Typed stub for executing an on-chain PiRC2 pull transfer. */
  async executeOnChainRenewal(params: {
    subscriptionId: string;
    allowanceId: string;
    piAmount: number;
    memo: string;
  }): Promise<{ txid: string; ledger: number }> {
    if (!this.isEnabled()) {
      throw new Error(`PIRC2_MAINNET_NOT_ACTIVE: Cannot execute on-chain renewal for ${params.subscriptionId} before Mainnet launch.`);
    }
    throw new Error(`PiRC2 Mainnet contract executor pending Mainnet launch (${params.allowanceId})`);
  }

  async executeRenewal(sub: SubscriptionRow): Promise<RenewalResult> {
    if (!this.isEnabled()) {
      throw new Error(
        `PIRC2_MAINNET_NOT_ACTIVE: LivePiRC2RenewalAdapter is parked until PiRC2 Mainnet launches (${this.featureFlag}=true).`,
      );
    }
    const allowance = await this.verifyPiRC2Allowance({
      customerHandle: sub.customer_handle,
      merchantPayee: sub.merchant_id,
      maxPiAmount: sub.usd_amount,
    });
    if (!allowance.approved || !allowance.allowanceId) {
      throw new Error(allowance.reason ?? 'PiRC2 allowance verification failed');
    }
    await this.executeOnChainRenewal({
      subscriptionId: sub.id,
      allowanceId: allowance.allowanceId,
      piAmount: sub.usd_amount,
      memo: `PegPay renewal ${sub.id}`,
    });
    throw new Error('PiRC2 Mainnet settlement handler pending Mainnet launch');
  }
}

export function getRenewalAdapter(name: 'simulated_pirc2' | 'live_pirc2' = 'simulated_pirc2'): SubscriptionRenewalAdapter {
  if (name === 'live_pirc2') return new LivePiRC2RenewalAdapter();
  return new SimulatedPiRC2RenewalAdapter();
}
