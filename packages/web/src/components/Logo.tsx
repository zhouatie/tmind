import React from 'react';

export interface LogoProps {
  size?: number;
  variant?: 'icon' | 'mark';
  className?: string;
}

export const Logo: React.FC<LogoProps> = ({
  size = 32,
  variant = 'icon',
  className,
}) => {
  if (variant === 'mark') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 512 512"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M 180 96 V 296 C 180 351.228 224.772 396 280 396 H 400"
          fill="none"
          stroke="currentColor"
          strokeWidth="56"
          strokeLinecap="round"
        />
        <path
          d="M 96 204 H 272"
          fill="none"
          stroke="currentColor"
          strokeWidth="56"
          strokeLinecap="round"
        />
        <circle cx="384" cy="204" r="48" fill="#0071E3" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect width="512" height="512" rx="116" fill="#181818" />
      <path
        d="M 204 132 V 300 C 204 344.183 239.817 380 284 380 H 376"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="48"
        strokeLinecap="round"
      />
      <path
        d="M 132 220 H 276"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="48"
        strokeLinecap="round"
      />
      <circle cx="364" cy="220" r="40" fill="#0071E3" />
    </svg>
  );
};
