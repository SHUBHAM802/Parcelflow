import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface QrCodeGraphicProps {
  value: string;
  size?: number;
  className?: string;
  label?: string;
}

export const QrCodeGraphic: React.FC<QrCodeGraphicProps> = ({
  value,
  size = 136,
  className = '',
  label
}) => {
  const [dataUrl, setDataUrl] = useState<string>('');

  useEffect(() => {
    let active = true;
    if (!value) {
      setDataUrl('');
      return;
    }
    QRCode.toDataURL(value, {
      width: size * 2,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#09090b',
        light: '#ffffff'
      }
    })
      .then((url) => {
        if (active) setDataUrl(url);
      })
      .catch((err) => {
        console.error('QR generation error:', err);
      });

    return () => {
      active = false;
    };
  }, [value, size]);

  if (!dataUrl) {
    return (
      <div
        style={{ width: size, height: size }}
        className={`bg-zinc-100 border border-zinc-200 rounded-lg flex items-center justify-center text-[10px] font-mono text-zinc-400 ${className}`}
      >
        QR...
      </div>
    );
  }

  return (
    <div className={`inline-flex flex-col items-center gap-1.5 ${className}`}>
      <div className="p-1.5 bg-white rounded-xl border border-zinc-200 shadow-2xs">
        <img
          src={dataUrl}
          alt={label || `QR code for ${value}`}
          width={size}
          height={size}
          className="block rounded"
        />
      </div>
      {label && (
        <span className="text-[10px] font-mono text-zinc-500 text-center max-w-[160px] truncate">
          {label}
        </span>
      )}
    </div>
  );
};
