import { Compass } from 'lucide-react';
import { Suspense, lazy } from 'react';
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes } from 'react-router';

import { AuthProvider } from './app/auth.js';
import { ProtectedRoute, RoleWorkspaceNoticePage } from './app/protected-route.js';
import { WorkspaceProvider, useWorkspace } from './app/workspace.js';
import { Card, EmptyState, buttonStyles } from './components/ui/index.js';
import { sampleWorkspace } from './dev-fixtures/workspace.fixture.js';
import { LoginPage } from './features/auth/LoginPage.js';
import { DashboardPage } from './features/dashboard/DashboardPage.js';
import { AppShell } from './layouts/AppShell.js';
import { PageHeader } from './layouts/PageHeader.js';

const ActivatePage = lazy(() =>
  import('./features/auth/ActivatePage.js').then((m) => ({ default: m.ActivatePage })),
);
const ResetPasswordPage = lazy(() =>
  import('./features/auth/ResetPasswordPage.js').then((m) => ({ default: m.ResetPasswordPage })),
);
const CandidateDetailPage = lazy(() =>
  import('./features/candidates/CandidateDetailPage.js').then((m) => ({
    default: m.CandidateDetailPage,
  })),
);
const CandidatesPage = lazy(() =>
  import('./features/candidates/CandidatesPage.js').then((m) => ({ default: m.CandidatesPage })),
);
const GlobalCandidatesPage = lazy(() =>
  import('./features/candidates/GlobalCandidatesPage.js').then((m) => ({
    default: m.GlobalCandidatesPage,
  })),
);
const ClientPortalPage = lazy(() =>
  import('./features/client-portal/ClientPortalPage.js').then((m) => ({
    default: m.ClientPortalPage,
  })),
);
const ClientDetailPage = lazy(() =>
  import('./features/clients/ClientDetailPage.js').then((m) => ({ default: m.ClientDetailPage })),
);
const ClientsPage = lazy(() =>
  import('./features/clients/ClientsPage.js').then((m) => ({ default: m.ClientsPage })),
);
const ConsentPortalPage = lazy(() =>
  import('./features/consent/ConsentPortalPage.js').then((m) => ({ default: m.ConsentPortalPage })),
);
const ConsentWithdrawalPage = lazy(() =>
  import('./features/consent/ConsentWithdrawalPage.js').then((m) => ({
    default: m.ConsentWithdrawalPage,
  })),
);
const ConsentDeletionPage = lazy(() =>
  import('./features/consent/ConsentDeletionPage.js').then((m) => ({
    default: m.ConsentDeletionPage,
  })),
);
const DesignSystemPage = lazy(() =>
  import('./features/design-system/DesignSystemPage.js').then((m) => ({
    default: m.DesignSystemPage,
  })),
);
const InterviewsPage = lazy(() =>
  import('./features/interviews/InterviewsPage.js').then((m) => ({ default: m.InterviewsPage })),
);
const RequisitionDetailPage = lazy(() =>
  import('./features/requisitions/RequisitionDetailPage.js').then((m) => ({
    default: m.RequisitionDetailPage,
  })),
);
const RequisitionsPage = lazy(() =>
  import('./features/requisitions/RequisitionsPage.js').then((m) => ({
    default: m.RequisitionsPage,
  })),
);
const ScorecardEditorPage = lazy(() =>
  import('./features/scorecards/ScorecardEditorPage.js').then((m) => ({
    default: m.ScorecardEditorPage,
  })),
);
const ScorecardIndexPage = lazy(() =>
  import('./features/scorecards/ScorecardIndexPage.js').then((m) => ({
    default: m.ScorecardIndexPage,
  })),
);
const ScorecardsPage = lazy(() =>
  import('./features/scorecards/ScorecardsPage.js').then((m) => ({ default: m.ScorecardsPage })),
);
const SettingsPage = lazy(() =>
  import('./features/settings/SettingsPage.js').then((m) => ({ default: m.SettingsPage })),
);

const IS_DEV_OR_TEST = import.meta.env.DEV || import.meta.env.MODE === 'test';

function RouteSuspenseFallback(): React.JSX.Element {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-[40vh] items-center justify-center text-sm text-fg-muted"
    >
      Loading workspace…
    </div>
  );
}

function RoleAwareShellWrapper(): React.JSX.Element {
  const { user } = useWorkspace();
  if (user.role === 'RECRUITER') {
    return <AppShell />;
  }
  return <Outlet />;
}

function NotFoundPage(): React.JSX.Element {
  return (
    <div>
      <PageHeader
        title="Page not found"
        description="The workspace route you requested does not exist."
      />
      <Card>
        <EmptyState
          icon={Compass}
          title="Route unavailable"
          description="Return to the recruiter dashboard to review candidates, requisitions, and upcoming interviews."
          action={
            <Link to="/dashboard" className={buttonStyles('primary', 'md')}>
              Back to dashboard
            </Link>
          }
        />
      </Card>
    </div>
  );
}

export function AppRoutes(): React.JSX.Element {
  return (
    <AuthProvider>
      <Suspense fallback={<RouteSuspenseFallback />}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/activate" element={<ActivatePage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/forgot-password" element={<Navigate to="/reset-password" replace />} />
          <Route path="/consent" element={<ConsentPortalPage />} />
          <Route path="/consent/withdraw" element={<ConsentWithdrawalPage />} />
          <Route path="/consent/deletion" element={<ConsentDeletionPage />} />

          <Route
            path="/client-portal"
            element={
              <ProtectedRoute allowedRoles={['CLIENT_HIRING_MANAGER']}>
                <ClientPortalPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/delivery-overview"
            element={
              <ProtectedRoute allowedRoles={['DELIVERY_HEAD']}>
                <RoleWorkspaceNoticePage role="DELIVERY_HEAD" />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard"
            element={
              <ProtectedRoute allowedRoles={['RECRUITER', 'CLIENT_HIRING_MANAGER']}>
                <RoleAwareShellWrapper />
              </ProtectedRoute>
            }
          >
            <Route index element={<DashboardPage />} />
          </Route>

          <Route
            path="/interviews"
            element={
              <ProtectedRoute allowedRoles={['RECRUITER', 'CLIENT_HIRING_MANAGER']}>
                <RoleAwareShellWrapper />
              </ProtectedRoute>
            }
          >
            <Route index element={<InterviewsPage />} />
          </Route>

          <Route
            path="/settings"
            element={
              <ProtectedRoute allowedRoles={['RECRUITER', 'CLIENT_HIRING_MANAGER', 'DELIVERY_HEAD']}>
                <RoleAwareShellWrapper />
              </ProtectedRoute>
            }
          >
            <Route index element={<SettingsPage />} />
          </Route>

          {IS_DEV_OR_TEST ? (
            <Route
              path="/dev/preview"
              element={
                <WorkspaceProvider value={sampleWorkspace}>
                  <AppShell />
                </WorkspaceProvider>
              }
            >
              <Route index element={<Navigate to="/dev/preview/dashboard" replace />} />
              <Route path="dashboard" element={<DashboardPage />} />
              <Route path="design-system" element={<DesignSystemPage />} />
            </Route>
          ) : null}

          <Route element={<ProtectedRoute allowedRoles={['RECRUITER']} />}>
            <Route element={<AppShell />}>
              <Route index element={<Navigate to="/dashboard" replace />} />
              <Route path="/clients" element={<ClientsPage />} />
              <Route path="/clients/:clientId" element={<ClientDetailPage />} />
              <Route path="/requisitions" element={<RequisitionsPage />} />
              <Route path="/requisitions/:requisitionId" element={<RequisitionDetailPage />} />
              <Route path="/scorecards" element={<ScorecardIndexPage />} />
              <Route path="/candidates" element={<GlobalCandidatesPage />} />
              <Route path="/requisitions/:requisitionId/candidates" element={<CandidatesPage />} />
              <Route
                path="/requisitions/:requisitionId/candidates/:candidateId"
                element={<CandidateDetailPage />}
              />
              <Route path="/requisitions/:requisitionId/scorecards" element={<ScorecardsPage />} />
              <Route
                path="/requisitions/:requisitionId/scorecards/:versionId"
                element={<ScorecardEditorPage />}
              />
              {IS_DEV_OR_TEST ? <Route path="/design-system" element={<DesignSystemPage />} /> : null}
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Route>
        </Routes>
      </Suspense>
    </AuthProvider>
  );
}

export function App(): React.JSX.Element {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

export default App;
