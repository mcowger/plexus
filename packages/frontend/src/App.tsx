import React from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { MainLayout } from './components/layout/MainLayout';
import { VersionReloader } from './components/VersionReloader';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { SidebarProvider } from './contexts/SidebarContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { ToastProvider } from './contexts/ToastContext';
import { Config } from './pages/Config';
import { CustomQuotaCheckers } from './pages/CustomQuotaCheckers';
import { Dashboard } from './pages/Dashboard';
import { Debug } from './pages/Debug';
import { Errors } from './pages/Errors';
import { Keys } from './pages/Keys';
import { Login } from './pages/Login';
import { Logs } from './pages/Logs';
import { McpPage } from './pages/Mcp';
import { Models } from './pages/Models';
import { MyKey } from './pages/MyKey';
import { Playground } from './pages/Playground';
import { Providers } from './pages/Providers';
import { Quotas } from './pages/Quotas';
import { SessionDetail } from './pages/SessionDetail';
import { Sessions } from './pages/Sessions';
import { SystemLogs } from './pages/SystemLogs';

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
