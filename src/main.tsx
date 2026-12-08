// En premier : limite de décompression des archives (EPUB, DOCX, paquets) avant tout autre module.
import './lib/zipLimits';
import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import './styles/skeuo.css';
import { App } from './App';
import { applyPlatformClass } from './lib/keys';
import { installErrorReporting } from './lib/diagnostics';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installTooltips } from './components/tooltips';
import { installClipGuard } from './lib/clipGuard';

// Classe platform-mac / platform-win sur <html> avant le premier rendu (barre de titre, raccourcis).
applyPlatformClass();
// Erreurs non rattrapées → journal de diagnostic local (app de bureau).
installErrorReporting();
// Infobulles HTML à la place des infobulles natives des attributs title.
installTooltips();
// Copies faites pendant qu'un espace chiffré est ouvert : vidées du presse-papiers au verrouillage.
installClipGuard();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary view="application">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

// Accès de test (dev, ou app lancée par un test de bout en bout avec MARGINALIA_E2E=1)
if (import.meta.env.DEV || new URLSearchParams(location.search).has('e2e')) {
  import('./lib/store').then((m) => ((window as any).__store = m.useStore));
}
