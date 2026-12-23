import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { connectLocalSocket, getStoredAuth, type StoredAuthSession } from './api/client';
import { syncEngine } from './sync/syncEngine';
import { AppLayout } from './components/Layout';
import { LoginPage } from './features/auth/LoginPage';
import { DashboardPage } from './features/dashboard/DashboardPage';
import { VehiclesPage } from './features/vehicles/VehiclesPage';
import { ParkingPage } from './features/parking/ParkingPage';
import { QRPage } from './features/qr/QRPage';
import { PaymentsPage } from './features/payments/PaymentsPage';
import { FilesPage } from './features/files/FilesPage';
import { SyncCenterPage } from './features/sync-center/SyncCenterPage';
import { AdminPage } from './features/admin/AdminPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export function App() {
  const [auth, setAuth] = useState<StoredAuthSession | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);

  useEffect(() => {
    void getStoredAuth().then((session) => {
      setAuth(session);
      setLoadingAuth(false);
    });
    void syncEngine.start();
    return () => syncEngine.stop();
  }, []);

  useEffect(() => {
    if (!auth) return;
    void connectLocalSocket((eventName) => {
      if (eventName === 'connect') {
        void syncEngine.runSyncCycle(true);
      } else {
        // Refresh local IndexedDB cache when another LAN device records a movement or payment
        void syncEngine.pullFromLocalServer().catch(() => {});
      }
    });
  }, [auth]);

  if (loadingAuth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-100 text-sm text-zinc-700">
        Loading local offline database…
      </div>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage onLoggedIn={setAuth} />} />
          {/* Permanent facility/zone QR deep links work even before login (non-PII aggregate only) */}
          <Route path="/q/:kind/:token" element={<QRPage />} />

          <Route
            path="/*"
            element={
              auth ? (
                <AppLayout auth={auth} onLogout={() => setAuth(null)}>
                  <Routes>
                    <Route path="/" element={<DashboardPage />} />
                    <Route path="/vehicles" element={<VehiclesPage />} />
                    <Route path="/parking" element={<ParkingPage />} />
                    <Route path="/qr" element={<QRPage />} />
                    <Route path="/payments" element={<PaymentsPage />} />
                    <Route path="/files" element={<FilesPage />} />
                    <Route path="/sync" element={<SyncCenterPage />} />
                    <Route path="/admin" element={<AdminPage />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </AppLayout>
              ) : (
                <Navigate to="/login" replace />
              )
            }
          />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
