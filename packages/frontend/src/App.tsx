import React, { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { MainLayout } from './components/layout/MainLayout';
import { SkeletonText } from './components/ui/Skeleton';
import { VersionReloader } from './components/VersionReloader';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { SidebarProvider } from './contexts/SidebarContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { ToastProvider } from './contexts/ToastContext';
import { Login } from './pages/Login';

// Route-level code splitting: every admin page is a lazy chunk downloaded
// only when its route is first visited (hashed, immutable-cached). The
// shell (layout, contexts, login) stays in the entry bundle so first paint
// never waits on Playground/Monaco/Recharts code.
const lazyPage = <M, K extends keyof M>(load: () => Promise<M>, name: K) =>
  lazy(async () => ({ default: (await load())[name] as React.ComponentType }));

const Dashboard = lazyPage(() => import('./pages/Dashboard'), 'Dashboard');
const Logs = lazyPage(() => import('./pages/Logs'), 'Logs');
const Sessions = lazyPage(() => import('./pages/Sessions'), 'Sessions');
const SessionDetail = lazyPage(() => import('./pages/SessionDetail'), 'SessionDetail');
const Debug = lazyPage(() => import('./pages/Debug'), 'Debug');
const Errors = lazyPage(() => import('./pages/Errors'), 'Errors');
const MyKey = lazyPage(() => import('./pages/MyKey'), 'MyKey');
const Providers = lazyPage(() => import('./pages/Providers'), 'Providers');
const Models = lazyPage(() => import('./pages/Models'), 'Models');
const Keys = lazyPage(() => import('./pages/Keys'), 'Keys');
const Config = lazyPage(() => import('./pages/Config'), 'Config');
const SystemLogs = lazyPage(() => import('./pages/SystemLogs'), 'SystemLogs');
const Quotas = lazyPage(() => import('./pages/Quotas'), 'Quotas');
const CustomQuotaCheckers = lazyPage(
  () => import('./pages/CustomQuotaCheckers'),
  'CustomQuotaCheckers'
);
const McpPage = lazyPage(() => import('./pages/Mcp'), 'McpPage');
const Playground = lazyPage(() => import('./pages/Playground'), 'Playground');

interface ProtectedRouteProps {
  children: React.ReactNode;
  /** When true, only admin principals can enter; limited users are redirected. */
  requireAdmin?: boolean;
}

const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children, requireAdmin }) => {
  const { adminKey, isLimited } = useAuth();
  const location = useLocation();

  if (!adminKey) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Limited (api-key) users can see a scoped subset of the admin panel. Admin-
  // only routes bounce them back to the Dashboard rather than showing an
  // access-denied screen — the sidebar doesn't even link to those routes for
  // them, so this handles direct-URL access.
  if (requireAdmin && isLimited) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
};

const AppRoutes = () => {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        path="/*"
        element={
          <ProtectedRoute>
            <MainLayout>
              <Suspense
                fallback={
                  <div className="p-6" aria-busy="true">
                    <SkeletonText lines={8} />
                  </div>
                }
              >
                <Routes>
                  {/* Accessible to both admin and limited users */}
                  <Route path="/" element={<Dashboard />} />
                  <Route path="/logs" element={<Logs />} />
                  <Route path="/sessions" element={<Sessions />} />
                  <Route path="/session" element={<SessionDetail />} />
                  <Route path="/debug" element={<Debug />} />
                  <Route path="/errors" element={<Errors />} />
                  <Route path="/me" element={<MyKey />} />

                  {/* Admin-only routes */}
                  <Route
                    path="/providers"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Providers />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/models"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Models />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/keys"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Keys />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/config"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Config />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/system-logs"
                    element={
                      <ProtectedRoute requireAdmin>
                        <SystemLogs />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/quotas"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Quotas />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/providers/custom-checkers"
                    element={
                      <ProtectedRoute requireAdmin>
                        <CustomQuotaCheckers />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/mcp"
                    element={
                      <ProtectedRoute requireAdmin>
                        <McpPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/playground"
                    element={
                      <ProtectedRoute requireAdmin>
                        <Playground />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </MainLayout>
          </ProtectedRoute>
        }
      />
    </Routes>
  );
};

const App = () => {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthProvider>
          <SidebarProvider>
            <AppRoutes />
            <VersionReloader />
          </SidebarProvider>
        </AuthProvider>
      </ToastProvider>
    </ThemeProvider>
  );
};

export default App;
