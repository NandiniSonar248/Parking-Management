import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

export function QRImage({ value, size = 180, alt = 'QR Code' }: { value: string; size?: number; alt?: string }) {
  const [dataUrl, setDataUrl] = useState<string>('');

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(value, { width: size, margin: 2, errorCorrectionLevel: 'M' })
      .then((url) => {
        if (active) setDataUrl(url);
      })
      .catch(() => {
        if (active) setDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [value, size]);

  if (!dataUrl) {
    return <div className="h-32 w-32 animate-pulse rounded bg-slate-100" />;
  }

  return <img src={dataUrl} width={size} height={size} alt={alt} className="rounded border border-slate-200 bg-white p-1" />;
}
