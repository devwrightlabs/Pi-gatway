import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ts from 'typescript';
import { ceilMicroPi } from '../../client/src/utils/playgroundLinks';
import { computePiAmount } from '../../src/pegging/compute';

type Quote = (usd: number, rate: number, buffer?: number) => number;

function loadWorkerQuote(): { quote: Quote; defaultBuffer: number } {
  const file = path.resolve(__dirname, '../../cloudflare/worker.js');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const names = new Set(['decimalToScaled', 'ceilDivBig', 'quoteUsdInPi', 'scaledToNumber', 'computePiAmountStroops']);
  const parts: string[] = [];
  let found = 0;
  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) {
      parts.push(node.getText(source));
      found++;
    } else if (ts.isVariableStatement(node) && node.declarationList.declarations.some((d) => d.name.getText(source) === 'DEFAULT_BUFFER')) {
      parts.push(node.getText(source));
      found++;
    }
  }
  if (found !== names.size + 1) throw new Error('Worker quote functions not found');
  return vm.runInNewContext(parts.join('\n') + '\n({ quote: computePiAmountStroops, defaultBuffer: DEFAULT_BUFFER })');
}

describe('POS client preview matches server quotes', () => {
  const worker = loadWorkerQuote();
  const fixtures: Array<[number, number]> = [
    [0.01, 0.0583],
    [0.1, 0.000001],
    [1.005, 1.02],
    [3.33, 0.333333],
    [5.69, 1.02],
    [8.5, 0.057842],
    [10, 0.058],
    [10, 0.5],
    [12.5, 1.5],
    [17.07, 0.3],
    [99.99, 0.1234567890123],
    [123.45, 1e-7],
    [0.29, 7],
    [100, 3],
  ];

  it('client ceilMicroPi equals Express and Worker POS quotes for the same rate and 2% buffer', () => {
    expect(worker.defaultBuffer).toBe(0.02);
    const cases = [...fixtures];
    for (let i = 1; i <= 60; i++) {
      cases.push([Math.round(i * 137) / 100, Number((0.0137 + i * 0.007919).toFixed(6))]);
    }
    for (const [usd, rate] of cases) {
      const client = ceilMicroPi(usd, rate, 0.02);
      const express = computePiAmount(usd, rate, 0.02, 'mock').piAmount;
      const cloudflare = worker.quote(usd, rate, worker.defaultBuffer);
      expect({ usd, rate, pi: client }).toEqual({ usd, rate, pi: express });
      expect({ usd, rate, pi: client }).toEqual({ usd, rate, pi: cloudflare });
    }
  });
});
