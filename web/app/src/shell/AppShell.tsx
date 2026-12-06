import { lazy, Suspense, useEffect } from 'react';
import { Outlet } from 'react-router';
import { exchangeOAuthCode, invalidateIntegrationQueries } from '@/data/integrations';
import { usePwa } from '@/lib/pwa';
import { resumeSession } from '@/party/listenTogether';
import { startPartySync } from '@/party/partySync';
import { useDiscordPresence } from '@/playback/discordPresence';
import { startHistoryReporting } from '@/playback/historyReporting';
import { useUi } from '@/state/ui';
import { Banner, bannerButtonClass } from './Banner';
import { MobileTopBar } from './MobileTopBar';
import { PlayerBar } from './PlayerBar';
import { Sidebar } from './Sidebar';
import { SidePanel } from './SidePanel';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

const FullScreenPlayer = lazy(() => import('./FullScreenPlayer').then((m) => ({ default: m.FullScreenPlayer })));

/**
 * The BASA 2.0 application frame: glass sidebar, scrolling content, floating
 * glass player pill (responsive mobile mini-player below 484px), slide-over
 * Up Next / Lyrics side panel, and PWA install/update banner when applicable.
 */
export function AppShell() {
  useKeyboardShortcuts();
  useDiscordPresence();
  useEffect(() => {
    resumeSession();
    return startPartySync();
  }, []);
  useEffect(() => startHistoryReporting(), []);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const exchange = params.get('exchange');
    const oauth = params.get('oauth');
    if (!exchange && !oauth) return;

    if (exchange) {
      params.delete('exchange');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
      window.history.replaceState(null, '', nextUrl);
      void exchangeOAuthCode(exchange).catch(() => {});
    } else {
      void invalidateIntegrationQueries();
    }
  }, []);

  const bannerDismissed = useUi((s) => s.installBannerDismissed);
  const dismissBanner = useUi((s) => s.dismissInstallBanner);
  const sidePanel = useUi((s) => s.sidePanel);
  const fullScreen = useUi((s) => s.fullScreen);
  const pwa = usePwa();

  let banner = null;
  if (pwa.updateAvailable) {
    banner = (
      <Banner
        title="A new BASA update is ready."
        detail="Reload to get the latest playback and UI improvements."
        action={
          <button className={bannerButtonClass} onClick={() => pwa.applyUpdate()}>
            Reload
          </button>
        }
        onDismiss={dismissBanner}
      />
    );
  } else if (pwa.installable && !pwa.installed && !bannerDismissed) {
    banner = (
      <Banner
        title="Install BASA as an app."
        detail="Launch BASA in its own window with media keys and offline app shell caching."
        action={
          <button className={bannerButtonClass} onClick={() => void pwa.promptInstall()}>
            Install BASA
          </button>
        }
        onDismiss={dismissBanner}
      />
    );
  }

  return (
    <div className="grid h-full grid-rows-[minmax(0,1fr)_auto]">
      <div className="relative min-h-0 overflow-hidden">
        <Sidebar />
        <MobileTopBar />
        <main
          id="scrollable-page"
          data-panel-open={sidePanel !== null || undefined}
          className="absolute inset-0 overflow-x-hidden overflow-y-auto pl-(--web-navigation-width) transition-[padding-inline-end] duration-(--duration-panel) ease-panel [scrollbar-gutter:stable] sm:data-panel-open:pr-(--side-panel-width) data-tint:bg-(--page-tint) data-tint:transition-[background-color] data-tint:duration-300 data-tint:ease-in max-sm:pt-(--mobile-top-bar-height) max-sm:pl-0"
        >
          <div className="min-h-full pb-[calc(var(--player-pill-height)+var(--player-bottom-offset)+44px)]">
            <Outlet />
          </div>
        </main>
        <PlayerBar />
        <SidePanel />
      </div>
      {banner}
      {fullScreen && (
        <Suspense fallback={null}>
          <FullScreenPlayer />
        </Suspense>
      )}
    </div>
  );
}
