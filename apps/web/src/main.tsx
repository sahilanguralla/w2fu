import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto/700.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './app/App';
import Providers from './app/Providers';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Missing #root mount container');
}

createRoot(rootEl).render(
  <React.StrictMode>
    <Providers>
      <App />
    </Providers>
  </React.StrictMode>,
);
