import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { ToastProvider } from './components/Toast.tsx';
import './index.css';
import { handOffBrokerLoginToOpener } from './utils/brokerConnect';

// A broker login tab hands its result to the tab that opened it and closes.
// If the browser keeps it open, the app below opens on the Brokers page.
handOffBrokerLoginToOpener();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </StrictMode>,
);
