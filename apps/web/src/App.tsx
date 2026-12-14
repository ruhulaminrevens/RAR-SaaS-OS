import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useSession } from './lib/session.tsx';
import { LoginPage, MfaPage } from './pages/Login.tsx';
import { ForgotPasswordPage, InvitePage, ResetPasswordPage } from './pages/Public.tsx';
import { WorkspacesPage } from './pages/Workspaces.tsx';
import { Shell } from './components/Shell.tsx';
import { DashboardPage } from './pages/Dashboard.tsx';
import { PlannedPage } from './pages/Planned.tsx';
import { AccountPage, MfaPanel, SessionsPanel } from './pages/Account.tsx';
import { BranchesPage, CompanySettingsPage, ModulesPage, TemplatesPage } from './pages/admin/Organization.tsx';
import { AccessReviewPage, InvitationsPage, MembersPage } from './pages/admin/Access.tsx';
import { AlertsPage, ApprovalsPage, MediaLibraryPage } from './pages/admin/Workflow.tsx';

export const HOME = '/command-center/executive-overview';

/** Pages that work with or without a session. */
const publicRoutes = [
  <Route key="fp" path="/forgot-password" element={<ForgotPasswordPage />} />,
  <Route key="rp" path="/reset-password" element={<ResetPasswordPage />} />,
  <Route key="inv" path="/invite" element={<InvitePage />} />,
];

export function App() {
  const { status, session } = useSession();
  const location = useLocation();
  if (status === 'loading') return <div className="boot" role="status" aria-live="polite">Loading…</div>;
  if (status === 'mfa') {
    return <Routes>{publicRoutes}<Route path="*" element={<MfaPage />} /></Routes>;
  }
  if (status === 'anonymous' || !session) {
    return (
      <Routes>
        {publicRoutes}
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname }} />} />
      </Routes>
    );
  }
  if (!session.context) {
    return (
      <Routes>
        {publicRoutes}
        <Route path="/workspaces" element={<WorkspacesPage />} />
        <Route path="*" element={<Navigate to="/workspaces" replace />} />
      </Routes>
    );
  }
  return (
    <Routes>
      {publicRoutes}
      <Route path="/login" element={<Navigate to={HOME} replace />} />
      <Route path="/workspaces" element={<WorkspacesPage />} />
      {/* key: switching company remounts the shell, which drops every company-scoped cache */}
      <Route element={<Shell key={session.context.companyId} />}>
        <Route path={HOME} element={<DashboardPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/command-center/approvals-inbox" element={<ApprovalsPage />} />
        <Route path="/command-center/alerts" element={<AlertsPage />} />
        <Route path="/organization/legal-entities" element={<CompanySettingsPage />} />
        <Route path="/organization/branches" element={<BranchesPage />} />
        <Route path="/organization/business-templates" element={<TemplatesPage />} />
        <Route path="/access/users" element={<MembersPage />} />
        <Route path="/access/invitations" element={<InvitationsPage />} />
        <Route path="/access/sessions" element={<><div className="page-head"><h1>Sessions</h1></div><SessionsPanel /></>} />
        <Route path="/access/mfa" element={<><div className="page-head"><h1>Two-step verification</h1></div><MfaPanel /></>} />
        <Route path="/access/access-review" element={<AccessReviewPage />} />
        <Route path="/addons/module-catalog" element={<ModulesPage />} />
        <Route path="/documents/media-library" element={<MediaLibraryPage />} />
        <Route path="*" element={<PlannedPage />} />
      </Route>
      <Route path="/" element={<Navigate to={HOME} replace />} />
    </Routes>
  );
}
