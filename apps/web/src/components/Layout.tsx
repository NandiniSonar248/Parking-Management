import React from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Car,
  ParkingSquare,
  QrCode,
  CreditCard,
  FolderOpen,
  RefreshCw,
  LogOut,
  ShieldCheck,
} from 'lucide-react';
import { ConnectivityBar } from './ConnectivityBar';
import { PageErrorBoundary } from './ErrorBoundary';
import { apiFetch, clearStoredAuth, disconnectLocalSocket, type StoredAuthSession } from '../api/client';
import { Button } from './ui';

export function AppLayout({
  auth,
  onLogout,
  children,
}: {
  auth: StoredAuthSession;
  onLogout: () => void;
  children: React.ReactNode;
}) {
  const navigate = useNavigate();
  const location = useLocation();

  const navItems = [
    { to: '/', label: 'Dashboard', icon: LayoutDashboard },
    { to: '/vehicles', label: 'Vehicles & Entry', icon: Car },
    { to: '/parking', label: 'Slot Map & Exit', icon: ParkingSquare },
    { to: '/qr', label: 'QR Scanner & Codes', icon: QrCode },
    { to: '/payments', label: 'Payments & Receipts', icon: CreditCard },
    { to: '/files', label: 'Offline File Vault', icon: FolderOpen },
    { to: '/sync', label: 'Sync & Chat', icon: RefreshCw },
    ...(auth.user.role === 'SUPER_ADMIN' || auth.user.role === 'PARKING_MANAGER'
      ? [{ to: '/admin', label: 'Admin & Backups', icon: ShieldCheck }]
      : []),
  ];

  async function handleLogout() {
    try {
      await apiFetch('/api/v1/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ refreshToken: auth.refreshToken }),
      });
    } catch {
      // Offline logout still clears local session
    }
    await clearStoredAuth();
    disconnectLocalSocket();
    onLogout();
    navigate('/login');
  }

  return (
    <div className="flex min-h-screen flex-col bg-stone-50">
      <ConnectivityBar />
      <div className="flex flex-1 flex-col md:flex-row">
        <aside className="no-print w-full border-b border-stone-200 bg-white md:w-64 md:border-b-0 md:border-r">
          <div className="border-b border-stone-100 p-4">
            <h1 className="text-base font-bold text-zinc-900">Basement Smart Parking</h1>
            <p className="mt-0.5 text-xs text-zinc-500">
              {auth.user.fullName} · <span className="font-semibold text-teal-700">{auth.user.role}</span>
            </p>
            <p className="text-[11px] text-zinc-400">Device: {auth.device.deviceCode}</p>
          </div>
          <nav className="flex gap-1 overflow-x-auto p-2 md:flex-col">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === '/'}
                  className={({ isActive }) =>
                    `flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-teal-50 text-teal-800'
                        : 'text-zinc-600 hover:bg-stone-100 hover:text-zinc-900'
                    }`
                  }
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  {item.label}
                </NavLink>
              );
            })}
          </nav>
          <div className="border-t border-slate-100 p-3">
            <Button variant="ghost" size="sm" onClick={handleLogout} className="w-full justify-start text-red-600">
              <LogOut className="h-4 w-4" /> Sign Out
            </Button>
          </div>
        </aside>
        <main className="flex-1 p-4 md:p-6">
          <PageErrorBoundary resetKey={location.pathname}>{children}</PageErrorBoundary>
        </main>
      </div>
    </div>
  );
}
