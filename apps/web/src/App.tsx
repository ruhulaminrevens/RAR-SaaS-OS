import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useSession } from './lib/session.tsx';
import { LoginPage } from './pages/Login.tsx';
import { WorkspacesPage } from './pages/Workspaces.tsx';
import { Shell } from './components/Shell.tsx';
import { DashboardPage } from './pages/Dashboard.tsx';
import { PlannedPage } from './pages/Planned.tsx';

export const HOME = '/command-center/executive-overview';

export function App() {
  const { status, session } = useSession();
  const location = useLocation();
  if (status === 'loading') return <div className="boot" role="status" aria-live="polite">Loading…</div>;
  if (status === 'anonymous' || !session) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname }} />} />
      </Routes>
    );
  }
  if (!session.context) {
    return (
      <Routes>
        <Route path="/workspaces" element={<WorkspacesPage />} />
        <Route path="*" element={<Navigate to="/workspaces" replace />} />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route path="/login" element={<Navigate to={HOME} replace />} />
      <Route path="/workspaces" element={<WorkspacesPage />} />
      {/* key: switching company remounts the shell, which drops every company-scoped cache */}
      <Route element={<Shell key={session.context.companyId} />}>
        <Route path={HOME} element={<DashboardPage />} />
        <Route path="*" element={<PlannedPage />} />
      </Route>
      <Route path="/" element={<Navigate to={HOME} replace />} />
    </Routes>
  );
}
