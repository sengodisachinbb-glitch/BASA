import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { initPwa } from '@/lib/pwa';
import { queryClient } from '@/lib/queryClient';
import { routes } from '@/routes';
import { useAppSettings } from '@/state/appSettings';
import '@/styles/global.css';

initPwa();
void useAppSettings.getState().hydrate();

const router = createBrowserRouter(routes);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
