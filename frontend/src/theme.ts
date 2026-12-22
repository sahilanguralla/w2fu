import type { UiTheme } from '../../shared/types';

export const THEME_STORAGE_KEY = 'w2fu_ui_theme';
export const DEFAULT_UI_THEME: UiTheme = 'light';

export interface UiThemeMeta {
  id: UiTheme;
  label: string;
  shortLabel: string;
  description: string;
  swatchClass: string;
}

export const UI_THEMES: readonly UiThemeMeta[] = [
  {
    id: 'light',
    label: 'Light (Editorial Semantic)',
    shortLabel: 'Light',
    description: 'Calm warm-neutral surfaces with Semantic teal accents and tabular typography.',
    swatchClass: 'theme-swatch-light',
  },
  {
    id: 'dark',
    label: 'Dark (Slate Semantic)',
    shortLabel: 'Dark',
    description: 'High-contrast deep slate surfaces engineered for low-glare reading.',
    swatchClass: 'theme-swatch-dark',
  },
  {
    id: 'classic',
    label: 'Classic (Semantic UI)',
    shortLabel: 'Classic',
    description: 'Crisp Semantic UI blue/teal header, sharp card borders, and local Lato type.',
    swatchClass: 'theme-swatch-classic',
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
