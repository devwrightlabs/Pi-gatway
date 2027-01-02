
import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { createApp } from '../../src/api/app';
import { setupTestDb, teardownTestDb } from '../helpers/setup';
import { createMockPiClient, createMockPriceProvider } from '../helpers/factories';
import { formatTelegramPaymentAlert, formatDiscordPaymentAlert, type MerchantAlertInput } from '../../src/alerts/service';
import { PriceService, setPriceService } from '../../src/price/service';

const root = path.resolve(__dirname, '../..');
const due = Date.UTC(2030, 0, 15, 12);
function piOnly(payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  expect(text).not.toMatch(/[$π]/);
  expect(text).not.toContain('USD');
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Data = any;

function checkReminder(status: number, data: Data): void {
  expect(status).toBe(200);
  expect(data.shareText).toBe('Hi @alex_pi — quick reminder for "Design Retainer" (due Jan 15, 2030). Pay securely in Pi with a 90s locked rate: ' + data.shareUrl);
  piOnly(data.shareText);
  expect(data.invoice.usd_amount).toBe(24);
  expect(data.reminderCount).toBe(1);
}

describe('Express merchant-facing wording', () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    setupTestDb();
    createMockPriceProvider(1.5);
    createMockPiClient();
    app = createApp();
  });
  afterEach(() => teardownTestDb());

  const base: MerchantAlertInput = { eventType: 'charge.completed', title: 'Paid', message: 'Order', mode: 'test' };
  it.each([
    [31.2345678, '31.2345678'],
    [12.5, '12.5'],
    [0, '0'],
  ])('shows the stored Pi amount %s in Telegram and Discord alerts', (piAmount, expected) => {
    for (const usdAmount of [20, undefined]) {
      const event = { ...base, usdAmount, piAmount };
      const tg = formatTelegramPaymentAlert(event, '123');
      const dc = formatDiscordPaymentAlert(event);
      expect(tg.text).toContain('Amount: *' + expected + ' Pi*');
      expect(tg.chat_id).toBe('123');
      expect(dc.embeds[0].fields).toEqual([
        { name: 'Pi Amount', value: expected + ' Pi', inline: true },
        { name: 'Mode', value: 'TEST', inline: true },
      ]);
      piOnly(tg);
      piOnly(dc);
    }
  });

  it('omits the amount when an alert has no Pi amount', () => {
    const event = { ...base, usdAmount: 20 };
    const tg = formatTelegramPaymentAlert(event);
    const dc = formatDiscordPaymentAlert(event);
    expect(tg.text).toBe('*PegPay [TEST] — Paid*\nOrder');
    expect(dc.embeds[0].fields).toEqual([{ name: 'Mode', value: 'TEST', inline: true }]);
    piOnly(tg);
    piOnly(dc);
  });

  it('creates a neutral invoice reminder and preserves invoice data', async () => {
    const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_merchant_wording' }).expect(200);
    const auth = 'Bearer ' + signup.body.sessionToken;
    const invoice = await request(app).post('/v1/dashboard/invoices').set('Authorization', auth)
      .send({ customerHandle: '@alex_pi', title: 'Design Retainer', usdAmount: 24, interval: 'monthly', dueDate: due, mode: 'test' }).expect(201);
    const url = '/v1/dashboard/invoices/' + invoice.body.invoice.id;
    const reminder = await request(app).post(url + '/remind').set('Authorization', auth);
    checkReminder(reminder.status, reminder.body);
    await request(app).patch(url).set('Authorization', auth).send({ status: 'cancelled' }).expect(200);
    const closed = await request(app).post(url + '/remind').set('Authorization', auth);
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('INVOICE_CLOSED');
  });

  it.each(['/v1/dashboard/price', '/v1/rate'])('%s returns neutral price labels and unchanged values', async (route) => {
    const res = await request(app).get(route).expect(200);
    expect(res.body.examples).toEqual({ 'Example price in Pi': 6.8, 'Pi exchange rate': 1.5 });
    piOnly(Object.keys(res.body.examples));
    const offline = new PriceService({
      name: 'offline',
      fetchPrice: async () => { throw new Error('offline'); },
    });
    jest.spyOn(offline, 'getPrice').mockRejectedValue(new Error('offline'));
    setPriceService(offline);
    const unavailable = await request(app).get(route).expect(200);
    expect(unavailable.body.isLive).toBe(false);
    expect(unavailable.body.examples).toBeNull();
  });

  it('returns Pi-only templates from the test alert endpoint', async () => {
    const signup = await request(app).post('/v1/auth/signin').send({ accessToken: 'mock_merchant_wording_alert' }).expect(200);
    const res = await request(app).post('/v1/dashboard/alerts/test').set('Authorization', 'Bearer ' + signup.body.sessionToken).expect(200);
    expect(res.body.templates.telegram.text).toContain('Amount: *375.12 Pi*');
    expect(res.body.templates.discord.embeds[0].fields[0]).toEqual({ name: 'Pi Amount', value: '375.12 Pi', inline: true });
    piOnly(res.body.templates);
  });
});

describe('Worker merchant-facing wording', () => {
  let data: Data;
  beforeAll(() => {
    const raw = execFileSync(process.execPath, ['--no-warnings', path.join(root, 'tests/helpers/worker-merchant-wording-harness.mjs')], { cwd: root, encoding: 'utf8' });
    data = JSON.parse(raw.trim().split('\n').pop() as string);
  });
  it('sends refund alerts with the stored Pi amount', () => {
    expect(data.refundStatus).toBe(201);
    expect(data.alerts).toHaveLength(1);
    const alert = data.alerts[0];
    expect(alert.eventType).toBe('refund.recorded');
    expect(alert.telegram.text).toContain('Amount: *31.2345678 Pi*');
    expect(alert.discord.embeds[0].fields[0]).toEqual({ name: 'Pi Amount', value: '31.2345678 Pi', inline: true });
    piOnly(alert);
  });
  it('returns Pi-only templates from the test alert endpoint', () => {
    expect(data.testAlert.status).toBe(200);
    expect(data.testAlert.data.templates.telegram.text).toContain('Amount: *375.12 Pi*');
    expect(data.testAlert.data.templates.discord.embeds[0].fields[0]).toEqual({ name: 'Pi Amount', value: '375.12 Pi', inline: true });
    piOnly(data.testAlert.data.templates);
  });
  it('omits the amount when an alert has no Pi amount', () => {
    expect(data.missingPi.telegram.text).toBe('*PegPay [TEST] — Paid*\nOrder');
    expect(data.missingPi.discord.embeds[0].fields).toEqual([{ name: 'Mode', value: 'TEST', inline: true }]);
    piOnly(data.missingPi);
  });
  it('creates a neutral invoice reminder and preserves invoice data', () => {
    checkReminder(data.reminder.status, data.reminder.data);
    expect(data.closed.status).toBe(409);
    expect(data.closed.data.error.code).toBe('INVOICE_CLOSED');
  });
  it('returns neutral price labels and unchanged values', () => {
    for (const route of ['/v1/dashboard/price', '/v1/rate']) {
      expect(data.prices[route].status).toBe(200);
      expect(data.prices[route].data.examples).toEqual({ 'Example price in Pi': 6.8, 'Pi exchange rate': 1.5 });
    }
    expect(data.prices.unavailable.data.isLive).toBe(false);
    expect(data.prices.unavailable.data.examples).toBeNull();
  });
});
