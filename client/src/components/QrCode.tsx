import React, { useMemo } from 'react';
import { generateQrMatrix } from '../utils/qr';

export const QrCodeSvg: React.FC<{ value: string; size?: number; fg?: string; bg?: string; label?: string }> = ({
  value,
  size = 160,
  fg = '#0F172A',
  bg = '#FFFFFF',
  label = 'Payment QR code',
}) => {
  const matrix = useMemo(() => generateQrMatrix(value), [value]);
  const n = matrix.length;
  const quiet = 2;
  const viewSize = n + quiet * 2;

  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      className="rounded-xl border border-[#E6DAC8] bg-white shrink-0"
    >
      <rect width={viewSize} height={viewSize} fill={bg} />
      {matrix.map((row, r) =>
        row.map((cell, c) =>
          cell ? <rect key={`${r}-${c}`} x={c + quiet} y={r + quiet} width="1" height="1" fill={fg} /> : null,
        ),
      )}
    </svg>
  );
};
