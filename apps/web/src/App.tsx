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
import { ImportPage, PartiesPage, PriceListsPage, ProductsPage, RefListPage, SkuBarcodePage, TaxCodesPage, UnitsPage } from './pages/business/MasterData.tsx';
import { AdjustmentsPage, AvailabilityPage, ReservationsPage, StockLedgerPage, TransfersPage, ValuationPage, WarehousesPage } from './pages/business/Inventory.tsx';
import { DeliveriesPage, GoodsReceiptsPage, MatchingPage, PurchaseOrdersPage, PurchaseReturnsPage, SalesInvoicesPage, SalesOrdersPage, SalesReturnsPage, SupplierBillsPage } from './pages/business/Trade.tsx';
import { ChartOfAccountsPage, CostCentersPage, ExchangeRatesPage, FiscalPeriodsPage, GeneralLedgerPage, JournalsPage, OpeningBalancesPage, TrialBalancePage } from './pages/business/Accounting.tsx';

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
        {/* S200 business master data */}
        <Route path="/organization/parties" element={<PartiesPage />} />
        <Route path="/organization/cost-centers" element={<CostCentersPage />} />
        <Route path="/catalog/products" element={<ProductsPage kind="goods" title="Products" intro="Stock items shared by the companies of this group; prices, taxes and accounts are set per company." />} />
        <Route path="/catalog/services" element={<ProductsPage kind="service" title="Services" intro="Non-stock items you sell or buy." />} />
        <Route path="/catalog/variants" element={<ProductsPage kind="all" title="Variants" intro="Open an item to add variants (size, colour) with their own SKU." />} />
        <Route path="/catalog/sku-and-barcodes" element={<SkuBarcodePage />} />
        <Route path="/catalog/categories" element={<RefListPage path="categories" title="Categories" intro="Product categories, optionally nested." />} />
        <Route path="/catalog/brands" element={<RefListPage path="brands" title="Brands" intro="Brands used on products and pricing rules." />} />
        <Route path="/catalog/units-and-conversions" element={<UnitsPage />} />
        <Route path="/catalog/tax-categories" element={<TaxCodesPage />} />
        <Route path="/catalog/price-lists" element={<PriceListsPage />} />
        <Route path="/catalog/import" element={<ImportPage />} />
        {/* S210 accounting core */}
        <Route path="/accounting/chart-of-accounts" element={<ChartOfAccountsPage />} />
        <Route path="/accounting/fiscal-periods" element={<FiscalPeriodsPage />} />
        <Route path="/accounting/closing" element={<FiscalPeriodsPage closing />} />
        <Route path="/accounting/journal-vouchers" element={<JournalsPage />} />
        <Route path="/accounting/journal-vouchers/:id" element={<JournalsPage />} />
        <Route path="/accounting/opening-balances" element={<OpeningBalancesPage />} />
        <Route path="/accounting/general-ledger" element={<GeneralLedgerPage />} />
        <Route path="/accounting/trial-balance" element={<TrialBalancePage />} />
        <Route path="/accounting/exchange-rates" element={<ExchangeRatesPage />} />
        {/* S220 inventory */}
        <Route path="/inventory/warehouses" element={<WarehousesPage />} />
        <Route path="/inventory/availability" element={<AvailabilityPage />} />
        <Route path="/inventory/stock-ledger" element={<StockLedgerPage />} />
        <Route path="/inventory/reservations" element={<ReservationsPage />} />
        <Route path="/inventory/adjustments" element={<AdjustmentsPage />} />
        <Route path="/inventory/adjustments/:id" element={<AdjustmentsPage />} />
        <Route path="/inventory/transfers" element={<TransfersPage />} />
        <Route path="/inventory/transfers/:id" element={<TransfersPage />} />
        <Route path="/inventory/valuation" element={<ValuationPage />} />
        {/* S300 purchase / S310 sales */}
        <Route path="/purchase/purchase-orders" element={<PurchaseOrdersPage />} />
        <Route path="/purchase/purchase-orders/:id" element={<PurchaseOrdersPage />} />
        <Route path="/purchase/goods-receipts" element={<GoodsReceiptsPage />} />
        <Route path="/purchase/goods-receipts/:id" element={<GoodsReceiptsPage />} />
        <Route path="/purchase/three-way-matching" element={<MatchingPage />} />
        <Route path="/purchase/supplier-bills" element={<SupplierBillsPage />} />
        <Route path="/purchase/supplier-bills/:id" element={<SupplierBillsPage />} />
        <Route path="/purchase/purchase-returns" element={<PurchaseReturnsPage />} />
        <Route path="/purchase/purchase-returns/:id" element={<PurchaseReturnsPage />} />
        <Route path="/sales/sales-orders" element={<SalesOrdersPage />} />
        <Route path="/sales/sales-orders/:id" element={<SalesOrdersPage />} />
        <Route path="/sales/delivery-orders" element={<DeliveriesPage />} />
        <Route path="/sales/delivery-orders/:id" element={<DeliveriesPage />} />
        <Route path="/sales/returns" element={<SalesReturnsPage />} />
        <Route path="/sales/returns/:id" element={<SalesReturnsPage />} />
        <Route path="/invoicing/sales-invoices" element={<SalesInvoicesPage />} />
        <Route path="/invoicing/sales-invoices/:id" element={<SalesInvoicesPage />} />
        <Route path="*" element={<PlannedPage />} />
      </Route>
      <Route path="/" element={<Navigate to={HOME} replace />} />
    </Routes>
  );
}
