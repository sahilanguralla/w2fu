import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider } from '@mui/material/styles';
import type { UiTheme } from '@w2fu/shared';
import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { applyTheme, buildMuiTheme, loadSavedTheme, saveAndApplyTheme } from '../theme';

interface UiThemeContextValue {
  uiTheme: UiTheme;
  setUiTheme: (next: UiTheme) => void;
}

const UiThemeContext = createContext<UiThemeContextValue>({
  uiTheme: 'light',
  setUiTheme: () => {},
});

export function useUiTheme(): UiThemeContextValue {
  return useContext(UiThemeContext);
}

function readCspNonce(): string | undefined {
  if (typeof document === 'undefined') {
    return undefined;
  }
  const meta = document.querySelector('meta[name="csp-nonce"]');
  const content = meta?.getAttribute('content')?.trim() || '';
  if (!content || content === '{{CSP_NONCE}}') {
    return undefined;
  }
  return content;
}

export default function Providers({ children }: { children: React.ReactNode }) {
  const [uiTheme, setUiThemeState] = useState<UiTheme>(() => applyTheme(loadSavedTheme()));

  const setUiTheme = useCallback((next: UiTheme) => {
    const applied = saveAndApplyTheme(next);
    setUiThemeState(applied);
  }, []);

  const emotionCache = useMemo(() => {
    const nonce = readCspNonce();
    return createCache({
      key: 'w2fu',
      nonce,
      prepend: true,
    });
  }, []);

  const muiTheme = useMemo(() => buildMuiTheme(uiTheme), [uiTheme]);

  const ctxValue = useMemo(() => ({ uiTheme, setUiTheme }), [uiTheme, setUiTheme]);

  return (
    <CacheProvider value={emotionCache}>
      <UiThemeContext.Provider value={ctxValue}>
        <ThemeProvider theme={muiTheme}>
          <CssBaseline />
          {children}
        </ThemeProvider>
      </UiThemeContext.Provider>
    </CacheProvider>
  );
}
