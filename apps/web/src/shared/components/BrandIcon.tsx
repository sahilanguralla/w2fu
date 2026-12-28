import Box from '@mui/material/Box';
import type { UiTheme } from '@w2fu/shared';
import React, { useId } from 'react';
import { useUiTheme } from '../../app/Providers';

export interface BrandIconPalette {
  bgStart: string;
  bgEnd: string;
  fg: string;
  accent: string;
  slash: string;
}

const BRAND_ICON_PALETTES: Record<UiTheme, BrandIconPalette> = {
  light: {
    bgStart: '#0f766e',
    bgEnd: '#115e59',
    fg: '#ffffff',
    accent: '#5eead4',
    slash: '#e11d48',
  },
  dark: {
    bgStart: '#2dd4bf',
    bgEnd: '#14b8a6',
    fg: '#0b1120',
    accent: '#f0fdfa',
    slash: '#e11d48',
  },
  classic: {
    bgStart: '#1976d2',
    bgEnd: '#1565c0',
    fg: '#ffffff',
    accent: '#80cbc4',
    slash: '#d32f2f',
  },
};

export function resolveBrandIconPalette(theme: UiTheme | string | undefined): BrandIconPalette {
  if (theme === 'dark' || theme === 'classic' || theme === 'light') {
    return BRAND_ICON_PALETTES[theme];
  }
  return BRAND_ICON_PALETTES.light;
}

export interface BrandIconProps {
  size?: number;
  theme?: UiTheme;
  decorative?: boolean;
}

export default function BrandIcon({
  size = 34,
  theme,
  decorative = true,
}: BrandIconProps): React.JSX.Element {
  const { uiTheme } = useUiTheme();
  const palette = resolveBrandIconPalette(theme ?? uiTheme);
  const rawId = useId();
  const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
  const bgGradId = `w2fu-bg-${safeId}`;
  const clipId = `w2fu-clip-${safeId}`;

  return (
    <Box
      component="svg"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      data-testid="brand-icon"
      aria-hidden={decorative ? 'true' : undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : 'w2fu'}
      sx={{ display: 'block', flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={bgGradId} x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={palette.bgStart} />
          <stop offset="100%" stopColor={palette.bgEnd} />
        </linearGradient>
        <clipPath id={clipId}>
          <rect x="2" y="2" width="60" height="60" rx="14" />
        </clipPath>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="14" fill={`url(#${bgGradId})`} />
      <path
        d="M2 52 L62 12 L62 62 L2 62 Z"
        fill="#000000"
        fillOpacity="0.14"
        clipPath={`url(#${clipId})`}
      />
      <path
        d="M4 53 L31 31 L60 11 L33 35 Z"
        fill={palette.accent}
        fillOpacity="0.22"
        clipPath={`url(#${clipId})`}
      />
      <path d="M22 19 L22 32 L15 42 Z" fill={palette.fg} fillOpacity="0.58" />
      <path d="M22 19 L29 42 L22 32 Z" fill={palette.fg} fillOpacity="0.78" />
      <path d="M7.5 14 L22 32 L15 42 Z" fill={palette.fg} />
      <path d="M36.5 14 L29 42 L22 32 Z" fill={palette.fg} fillOpacity="0.92" />
      <path d="M40.5 19.5 L45 14 L53 14 L56.5 19.5 Z" fill={palette.accent} fillOpacity="0.78" />
      <path d="M50.5 19.5 L56.5 19.5 L56.5 23.5 L45 37 L39 37 Z" fill={palette.accent} />
      <path d="M39 37 L56.5 37 L56.5 42 L39 42 Z" fill={palette.accent} fillOpacity="0.84" />
      <path d="M8 52.5 L37 46 L56 49.2 L35 51.8 Z" fill={palette.slash} />
    </Box>
  );
}
