import { createTheme, type Theme } from '@mui/material/styles';
import type { UiTheme } from '@w2fu/shared';

export const THEME_STORAGE_KEY = 'w2fu_ui_theme';
export const DEFAULT_UI_THEME: UiTheme = 'light';

export interface UiThemeMeta {
  id: UiTheme;
  label: string;
  shortLabel: string;
  description: string;
  previewBg: string;
  previewBar: string;
  previewAccent: string;
}

export const UI_THEMES: readonly UiThemeMeta[] = [
  {
    id: 'light',
    label: 'Light (Editorial Material)',
    shortLabel: 'Light',
    description: 'Calm warm-neutral surfaces with teal Material accents and tabular typography.',
    previewBg: '#f7f8f5',
    previewBar: '#111827',
    previewAccent: '#0f766e',
  },
  {
    id: 'dark',
    label: 'Dark (Slate Material)',
    shortLabel: 'Dark',
    description: 'High-contrast deep slate surfaces engineered for low-glare reading.',
    previewBg: '#0f172a',
    previewBar: '#e2e8f0',
    previewAccent: '#2dd4bf',
  },
  {
    id: 'classic',
    label: 'Classic (High-Contrast Blue)',
    shortLabel: 'Classic',
    description: 'Crisp white surfaces with deep slate AppBar and bold blue/teal Material accents.',
    previewBg: '#ffffff',
    previewBar: '#1b1c1d',
    previewAccent: '#1976d2',
  },
] as const;

export function isUiTheme(val: unknown): val is UiTheme {
  return val === 'light' || val === 'dark' || val === 'classic';
}

export function loadSavedTheme(): UiTheme {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (isUiTheme(stored)) {
        return stored;
      }
    }
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return DEFAULT_UI_THEME;
}

export function applyTheme(theme: UiTheme): UiTheme {
  const resolved: UiTheme = isUiTheme(theme) ? theme : DEFAULT_UI_THEME;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = resolved;
  }
  return resolved;
}

export function saveAndApplyTheme(theme: UiTheme): UiTheme {
  const resolved: UiTheme = isUiTheme(theme) ? theme : DEFAULT_UI_THEME;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, resolved);
    }
  } catch {
    // Ignore storage write errors (e.g. private browsing quota).
  }
  return applyTheme(resolved);
}

export function buildMuiTheme(themeId: UiTheme): Theme {
  const isDark = themeId === 'dark';
  const isClassic = themeId === 'classic';

  return createTheme({
    palette: {
      mode: isDark ? 'dark' : 'light',
      primary: {
        main: isDark ? '#2dd4bf' : isClassic ? '#1976d2' : '#0f766e',
      },
      secondary: {
        main: isDark ? '#38bdf8' : isClassic ? '#00897b' : '#0369a1',
      },
      background: {
        default: isDark ? '#0b1120' : isClassic ? '#f5f7fa' : '#f7f8f5',
        paper: isDark ? '#111827' : '#ffffff',
      },
      success: {
        main: isDark ? '#34d399' : '#15803d',
      },
      warning: {
        main: isDark ? '#fbbf24' : '#b45309',
      },
      error: {
        main: isDark ? '#f87171' : '#b91c1c',
      },
    },
    typography: {
      fontFamily: '"Roboto", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      h5: { fontWeight: 700, letterSpacing: '-0.02em' },
      h6: { fontWeight: 700, letterSpacing: '-0.01em' },
      subtitle1: { fontWeight: 600 },
      subtitle2: { fontWeight: 600 },
      button: { textTransform: 'none', fontWeight: 600 },
    },
    shape: {
      borderRadius: isClassic ? 6 : 10,
    },
    components: {
      MuiCssBaseline: {
        styleOverrides: {
          body: {
            overflowX: 'hidden',
            fontVariantNumeric: 'tabular-nums',
          },
          '.mono-value': {
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
            fontVariantNumeric: 'tabular-nums',
          },
        },
      },
      MuiCard: {
        defaultProps: { variant: 'outlined' },
      },
      MuiPaper: {
        defaultProps: { variant: 'outlined' },
      },
      MuiTableCell: {
        styleOverrides: {
          head: {
            fontWeight: 700,
            whiteSpace: 'nowrap',
          },
        },
      },
      MuiAppBar: {
        styleOverrides: {
          root: isClassic ? { backgroundColor: '#1b1c1d', color: '#ffffff' } : undefined,
        },
      },
      MuiButton: {
        defaultProps: { disableElevation: true },
      },
      MuiTextField: {
        defaultProps: { size: 'small' },
      },
      MuiFormControl: {
        defaultProps: { size: 'small' },
      },
      MuiSelect: {
        defaultProps: { size: 'small' },
      },
      MuiChip: {
        defaultProps: { size: 'small' },
      },
    },
  });
}
