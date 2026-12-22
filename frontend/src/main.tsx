import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { applyTheme, loadSavedTheme } from './theme';

applyTheme(loadSavedTheme());

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
