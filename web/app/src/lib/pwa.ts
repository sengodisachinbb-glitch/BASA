import { create } from 'zustand';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface PwaState {
  installable: boolean;
  installed: boolean;
  updateAvailable: boolean;
  offline: boolean;
  promptInstall: () => Promise<boolean>;
  applyUpdate: () => void;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let waitingWorker: ServiceWorker | null = null;

export const usePwa = create<PwaState>()(() => ({
  installable: false,
  installed: typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches,
  updateAvailable: false,
  offline: typeof navigator !== 'undefined' ? !navigator.onLine : false,

  async promptInstall() {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      deferredPrompt = null;
      usePwa.setState({ installable: false, installed: true });
      return true;
    }
    return false;
  },

  applyUpdate() {
    if (waitingWorker) {
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      window.location.reload();
    }
  },
}));

export function initPwa(): void {
  if (typeof window === 'undefined') return;

  window.addEventListener('online', () => usePwa.setState({ offline: false }));
  window.addEventListener('offline', () => usePwa.setState({ offline: true }));

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    usePwa.setState({ installable: true });
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    usePwa.setState({ installable: false, installed: true });
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then((reg) => {
          if (reg.waiting) {
            waitingWorker = reg.waiting;
            usePwa.setState({ updateAvailable: true });
          }
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                waitingWorker = installing;
                usePwa.setState({ updateAvailable: true });
              }
            });
          });
        })
        .catch(() => {
          // Graceful no-op when SW blocked (e.g. private browsing restrictions)
        });
    });
  }
}
