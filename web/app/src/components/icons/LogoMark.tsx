import icLogoUrl from '@/assets/ic-logo.webp';

/**
 * BASA's signature full-color glowing emblem (`ic_logo.webp` from sharedUi),
 * preserving the 450:560 aspect ratio from commit c9cc4e6 / ea0c292.
 */
export function LogoMark({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <img
      src={icLogoUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className}
      style={{
        display: 'inline-block',
        width: size,
        height: Math.round((size * 560) / 450),
        objectFit: 'contain',
        borderRadius: Math.max(4, Math.round(size * 0.2)),
      }}
    />
  );
}
