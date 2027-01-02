import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

describe('merchant dashboard currency display', () => {
  it('contains no dollar or pi-symbol display text in billing or developer descriptions', () => {
    const billing = read('client/src/components/BillingTab.tsx');
    expect(billing).not.toContain('Enter a USD amount');
    expect(billing).not.toContain('placeholder="USD"');
    expect(billing).not.toMatch(/\$\{[^}]*usd_amount/);
    expect(billing).not.toContain('π');
    expect(billing).toContain('{formatExactPi(r.pi_amount)} Pi');
    expect(read('client/src/components/DevTab.tsx')).not.toContain('USD-pegged');
  });
});
