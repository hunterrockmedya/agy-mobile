import React, { useId } from 'react';

interface AgyLogoProps {
  size?: number;
  className?: string;
}

export const AgyLogo: React.FC<AgyLogoProps> = ({ size = 28, className = '' }) => {
  const uid = useId().replace(/:/g, '');
  const gradLeft = `agy-ribbon-l-${uid}`;
  const gradRight = `agy-ribbon-r-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradLeft} x1="12" y1="54" x2="38" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="55%" stopColor="#22D3EE" />
          <stop offset="100%" stopColor="#34D399" />
        </linearGradient>
        <linearGradient id={gradRight} x1="28" y1="12" x2="52" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#A855F7" />
          <stop offset="55%" stopColor="#EC4899" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
      </defs>

      <path
        d="M15 50C18.5 34 25.5 14 33 11.5C35.8 10.6 38.2 12.8 36.6 16.2C31.2 27.6 25.5 39.8 22.8 50.5C21.8 54 14.2 53.5 15 50Z"
        fill={`url(#${gradLeft})`}
      />

      <path
        d="M31.5 19.5C37.5 26 44 37.5 48.8 49.5C50.2 53 43.2 54.5 41.2 50.4C37.4 42.4 33.2 33.8 28.5 26.8C26.5 23.8 29.2 17.5 31.5 19.5Z"
        fill={`url(#${gradRight})`}
        opacity="0.94"
      />

      <circle cx="32" cy="40.5" r="4" fill="#F8FAFC" />
      <circle cx="32" cy="40.5" r="2.2" fill="#38BDF8" />
    </svg>
  );
};
