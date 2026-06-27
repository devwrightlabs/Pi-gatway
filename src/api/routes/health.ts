import { Router } from 'express';
import { getPriceService } from '../../price/service';
import { getDb } from '../../db';

const router = Router();

router.get('/health', (_req, res) => {
  res.json({ status: 'ok', ts: Date.now() });
});

router.get('/health/ready', async (_req, res) => {
  const checks: Record<string, string> = {};

  // DB check
  try {
    getDb().prepare('SELECT 1').get();
    checks['db'] = 'ok';
  } catch {
    checks['db'] = 'fail';
  }

  // Price circuit check (doesn't fetch — just reports circuit state)
  try {
    const priceSvc = getPriceService();
    checks['price_circuit'] = priceSvc.getCircuitState();
  } catch {
    checks['price_circuit'] = 'unknown';
  }

  const healthy = Object.values(checks).every((v) => v === 'ok' || v === 'CLOSED' || v === 'HALF_OPEN');
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ready' : 'degraded', checks });
});

router.get('/health/live', (_req, res) => {
  res.json({ status: 'alive', ts: Date.now() });
});

export { router as healthRouter };
