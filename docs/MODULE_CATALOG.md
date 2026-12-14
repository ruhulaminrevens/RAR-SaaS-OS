# Module and submenu tree

All routes are proposed, not implemented. Routes are relative to selected tenant workspace; server resolves scope independently. Platform-only routes use separate platform context. Read permission codes are manifest seeds; writes require explicit resource action grants. Nested groups may be added without changing stable IDs.

## M01 — Command Center (P1)

Root: `/command-center`. Scoped KPI drilldown; reconcile to source transactions.

| Submenu | Route | Read permission |
|---|---|---|
| Executive overview | `/command-center/executive-overview` | `command-center.executive-overview.read` |
| Finance dashboard | `/command-center/finance-dashboard` | `command-center.finance-dashboard.read` |
| Operations dashboard | `/command-center/operations-dashboard` | `command-center.operations-dashboard.read` |
| Sales dashboard | `/command-center/sales-dashboard` | `command-center.sales-dashboard.read` |
| HR dashboard | `/command-center/hr-dashboard` | `command-center.hr-dashboard.read` |
| Personal workspace | `/command-center/personal-workspace` | `command-center.personal-workspace.read` |
| Alerts | `/command-center/alerts` | `command-center.alerts.read` |
| Approvals inbox | `/command-center/approvals-inbox` | `command-center.approvals-inbox.read` |

## M02 — Organization Management (P1)

Root: `/organization`. Separate tenant, legal entity and location; no cross-entity posting.

| Submenu | Route | Read permission |
|---|---|---|
| Tenants (platform only) | `/organization/tenants-platform-only` | `organization.tenants-platform-only.read` |
| Legal entities | `/organization/legal-entities` | `organization.legal-entities.read` |
| Branches | `/organization/branches` | `organization.branches.read` |
| Departments | `/organization/departments` | `organization.departments.read` |
| Customers and suppliers | `/organization/parties` | `organization.parties.read` |
| Cost centers | `/organization/cost-centers` | `organization.cost-centers.read` |
| Business templates | `/organization/business-templates` | `organization.business-templates.read` |
| Fiscal settings | `/organization/fiscal-settings` | `organization.fiscal-settings.read` |
| Localization | `/organization/localization` | `organization.localization.read` |
| Company switcher | `/organization/company-switcher` | `organization.company-switcher.read` |

## M03 — User Management (P1)

Root: `/access`. Deny by default; tenant and legal entity memberships checked server-side.

| Submenu | Route | Read permission |
|---|---|---|
| Users | `/access/users` | `access.users.read` |
| Invitations | `/access/invitations` | `access.invitations.read` |
| Roles | `/access/roles` | `access.roles.read` |
| Permission sets | `/access/permission-sets` | `access.permission-sets.read` |
| Memberships | `/access/memberships` | `access.memberships.read` |
| Access scopes | `/access/access-scopes` | `access.access-scopes.read` |
| Sessions | `/access/sessions` | `access.sessions.read` |
| MFA | `/access/mfa` | `access.mfa.read` |
| Service accounts | `/access/service-accounts` | `access.service-accounts.read` |
| Access review | `/access/access-review` | `access.access-review.read` |

## M04 — AI Agent Hub (P7)

Root: `/ai`. Scoped retrieval and typed tool calls; no unrestricted database writes.

| Submenu | Route | Read permission |
|---|---|---|
| Agent catalog | `/ai/agent-catalog` | `ai.agent-catalog.read` |
| Chat | `/ai/chat` | `ai.chat.read` |
| Knowledge sources | `/ai/knowledge-sources` | `ai.knowledge-sources.read` |
| Tool registry | `/ai/tool-registry` | `ai.tool-registry.read` |
| Runs | `/ai/runs` | `ai.runs.read` |
| Approvals | `/ai/approvals` | `ai.approvals.read` |
| Policies | `/ai/policies` | `ai.policies.read` |
| Evaluation | `/ai/evaluation` | `ai.evaluation.read` |
| Usage & budgets | `/ai/usage-and-budgets` | `ai.usage-and-budgets.read` |
| Kill switch | `/ai/kill-switch` | `ai.kill-switch.read` |

## M05 — CRM (P4)

Root: `/crm`. Lead conversion reuses canonical party record.

| Submenu | Route | Read permission |
|---|---|---|
| Leads | `/crm/leads` | `crm.leads.read` |
| Contacts | `/crm/contacts` | `crm.contacts.read` |
| Accounts | `/crm/accounts` | `crm.accounts.read` |
| Deals | `/crm/deals` | `crm.deals.read` |
| Pipeline | `/crm/pipeline` | `crm.pipeline.read` |
| Activities | `/crm/activities` | `crm.activities.read` |
| Follow-ups | `/crm/follow-ups` | `crm.follow-ups.read` |
| Segments | `/crm/segments` | `crm.segments.read` |
| Consent | `/crm/consent` | `crm.consent.read` |
| Campaign attribution | `/crm/campaign-attribution` | `crm.campaign-attribution.read` |

## M06 — Sales (P3)

Root: `/sales`. Reservation and fulfillment separate; enforce credit and return policy.

| Submenu | Route | Read permission |
|---|---|---|
| Proposals | `/sales/proposals` | `sales.proposals.read` |
| Quotations | `/sales/quotations` | `sales.quotations.read` |
| Price lists | `/sales/price-lists` | `sales.price-lists.read` |
| Sales orders | `/sales/sales-orders` | `sales.sales-orders.read` |
| Delivery orders | `/sales/delivery-orders` | `sales.delivery-orders.read` |
| Returns | `/sales/returns` | `sales.returns.read` |
| Sales territories | `/sales/sales-territories` | `sales.sales-territories.read` |
| Targets | `/sales/targets` | `sales.targets.read` |
| Commission | `/sales/commission` | `sales.commission.read` |
| Collection follow-up | `/sales/collection-follow-up` | `sales.collection-follow-up.read` |

## M07 — Invoicing (P3)

Root: `/invoicing`. Only posting engine changes GL; numbered documents and immutable history.

| Submenu | Route | Read permission |
|---|---|---|
| Sales invoices | `/invoicing/sales-invoices` | `invoicing.sales-invoices.read` |
| Credit notes | `/invoicing/credit-notes` | `invoicing.credit-notes.read` |
| Debit notes | `/invoicing/debit-notes` | `invoicing.debit-notes.read` |
| Recurring invoices | `/invoicing/recurring-invoices` | `invoicing.recurring-invoices.read` |
| Money receipts | `/invoicing/money-receipts` | `invoicing.money-receipts.read` |
| Payment allocations | `/invoicing/payment-allocations` | `invoicing.payment-allocations.read` |
| Outstanding | `/invoicing/outstanding` | `invoicing.outstanding.read` |
| Print templates | `/invoicing/print-templates` | `invoicing.print-templates.read` |

## M08 — Purchase (P3)

Root: `/purchase`. PO/GRN/bill quantities reconcile; exceptions require approval.

| Submenu | Route | Read permission |
|---|---|---|
| Suppliers | `/purchase/suppliers` | `purchase.suppliers.read` |
| Requisitions | `/purchase/requisitions` | `purchase.requisitions.read` |
| RFQs | `/purchase/rfqs` | `purchase.rfqs.read` |
| Comparative statements | `/purchase/comparative-statements` | `purchase.comparative-statements.read` |
| Purchase orders | `/purchase/purchase-orders` | `purchase.purchase-orders.read` |
| Goods receipts | `/purchase/goods-receipts` | `purchase.goods-receipts.read` |
| Supplier bills | `/purchase/supplier-bills` | `purchase.supplier-bills.read` |
| Purchase returns | `/purchase/purchase-returns` | `purchase.purchase-returns.read` |
| Three-way matching | `/purchase/three-way-matching` | `purchase.three-way-matching.read` |
| Approvals | `/purchase/approvals` | `purchase.approvals.read` |

## M09 — Product & Service (P2)

Root: `/catalog`. Canonical SKU and UOM conversions; decimal quantities.

| Submenu | Route | Read permission |
|---|---|---|
| Products | `/catalog/products` | `catalog.products.read` |
| Services | `/catalog/services` | `catalog.services.read` |
| Categories | `/catalog/categories` | `catalog.categories.read` |
| Brands | `/catalog/brands` | `catalog.brands.read` |
| Variants | `/catalog/variants` | `catalog.variants.read` |
| SKU & barcodes | `/catalog/sku-and-barcodes` | `catalog.sku-and-barcodes.read` |
| Units & conversions | `/catalog/units-and-conversions` | `catalog.units-and-conversions.read` |
| Tax categories | `/catalog/tax-categories` | `catalog.tax-categories.read` |
| Price lists | `/catalog/price-lists` | `catalog.price-lists.read` |
| Bundles | `/catalog/bundles` | `catalog.bundles.read` |
| Import | `/catalog/import` | `catalog.import.read` |

## M10 — Inventory (P2)

Root: `/inventory`. Append-only movements; concurrency-safe available quantity and valuation.

| Submenu | Route | Read permission |
|---|---|---|
| Warehouses | `/inventory/warehouses` | `inventory.warehouses.read` |
| Bins | `/inventory/bins` | `inventory.bins.read` |
| Stock ledger | `/inventory/stock-ledger` | `inventory.stock-ledger.read` |
| Availability | `/inventory/availability` | `inventory.availability.read` |
| Reservations | `/inventory/reservations` | `inventory.reservations.read` |
| Transfers | `/inventory/transfers` | `inventory.transfers.read` |
| Stock counts | `/inventory/stock-counts` | `inventory.stock-counts.read` |
| Adjustments | `/inventory/adjustments` | `inventory.adjustments.read` |
| Lots & serials | `/inventory/lots-and-serials` | `inventory.lots-and-serials.read` |
| Expiry | `/inventory/expiry` | `inventory.expiry.read` |
| Valuation | `/inventory/valuation` | `inventory.valuation.read` |
| Reorder | `/inventory/reorder` | `inventory.reorder.read` |
| Stock aging | `/inventory/stock-aging` | `inventory.stock-aging.read` |

## M11 — Accounting (P2)

Root: `/accounting`. Balanced double-entry and period locks; reversals rather than deletion.

| Submenu | Route | Read permission |
|---|---|---|
| Chart of accounts | `/accounting/chart-of-accounts` | `accounting.chart-of-accounts.read` |
| Fiscal periods | `/accounting/fiscal-periods` | `accounting.fiscal-periods.read` |
| Journal vouchers | `/accounting/journal-vouchers` | `accounting.journal-vouchers.read` |
| General ledger | `/accounting/general-ledger` | `accounting.general-ledger.read` |
| Receivables | `/accounting/receivables` | `accounting.receivables.read` |
| Payables | `/accounting/payables` | `accounting.payables.read` |
| Trial balance | `/accounting/trial-balance` | `accounting.trial-balance.read` |
| Profit & loss | `/accounting/profit-and-loss` | `accounting.profit-and-loss.read` |
| Balance sheet | `/accounting/balance-sheet` | `accounting.balance-sheet.read` |
| Cash flow statement | `/accounting/cash-flow-statement` | `accounting.cash-flow-statement.read` |
| Currencies and exchange rates | `/accounting/exchange-rates` | `accounting.exchange-rates.read` |
| Opening balances | `/accounting/opening-balances` | `accounting.journal-vouchers.read` |
| Closing | `/accounting/closing` | `accounting.closing.read` |
| Intercompany & consolidation | `/accounting/intercompany-and-consolidation` | `accounting.intercompany-and-consolidation.read` |

## M12 — Cash & Bank (P3)

Root: `/treasury`. Receipt/payment allocations; maker-checker, bank statement matching.

| Submenu | Route | Read permission |
|---|---|---|
| Cash book | `/treasury/cash-book` | `treasury.cash-book.read` |
| Cash checker | `/treasury/cash-checker` | `treasury.cash-checker.read` |
| Bank accounts | `/treasury/bank-accounts` | `treasury.bank-accounts.read` |
| Bank closing | `/treasury/bank-closing` | `treasury.bank-closing.read` |
| Cheque register | `/treasury/cheque-register` | `treasury.cheque-register.read` |
| Cheque posting | `/treasury/cheque-posting` | `treasury.cheque-posting.read` |
| Collections | `/treasury/collections` | `treasury.collections.read` |
| Payments | `/treasury/payments` | `treasury.payments.read` |
| Bank reconciliation | `/treasury/bank-reconciliation` | `treasury.bank-reconciliation.read` |
| Cash transfers | `/treasury/cash-transfers` | `treasury.cash-transfers.read` |

## M13 — Finance Management (P3)

Root: `/finance`. Budget versions; forecasts never booked as actuals.

| Submenu | Route | Read permission |
|---|---|---|
| Budgets | `/finance/budgets` | `finance.budgets.read` |
| Forecasts | `/finance/forecasts` | `finance.forecasts.read` |
| Cost centers | `/finance/cost-centers` | `finance.cost-centers.read` |
| Expense claims | `/finance/expense-claims` | `finance.expense-claims.read` |
| Working capital | `/finance/working-capital` | `finance.working-capital.read` |
| Cash flow forecast | `/finance/cash-flow-forecast` | `finance.cash-flow-forecast.read` |
| Profitability | `/finance/profitability` | `finance.profitability.read` |
| Credit limits | `/finance/credit-limits` | `finance.credit-limits.read` |
| Financial planning | `/finance/financial-planning` | `finance.financial-planning.read` |

## M14 — Tax & VAT (P3)

Root: `/tax`. Versioned country packs; local professional verification before filing.

| Submenu | Route | Read permission |
|---|---|---|
| Jurisdictions | `/tax/jurisdictions` | `tax.jurisdictions.read` |
| Tax rules | `/tax/tax-rules` | `tax.tax-rules.read` |
| Tax codes | `/tax/tax-codes` | `tax.tax-codes.read` |
| Tax calculation | `/tax/tax-calculation` | `tax.tax-calculation.read` |
| Input/output tax | `/tax/input-output-tax` | `tax.input-output-tax.read` |
| Withholding | `/tax/withholding` | `tax.withholding.read` |
| Tax returns | `/tax/tax-returns` | `tax.tax-returns.read` |
| Compliance exports | `/tax/compliance-exports` | `tax.compliance-exports.read` |
| Rule effective dates | `/tax/rule-effective-dates` | `tax.rule-effective-dates.read` |

## M15 — Manufacturing (P6)

Root: `/manufacturing`. BOM snapshots; actual material, yield, scrap and WIP reconcile.

| Submenu | Route | Read permission |
|---|---|---|
| BOM & revisions | `/manufacturing/bom-and-revisions` | `manufacturing.bom-and-revisions.read` |
| Routings | `/manufacturing/routings` | `manufacturing.routings.read` |
| Work centers | `/manufacturing/work-centers` | `manufacturing.work-centers.read` |
| Production planning | `/manufacturing/production-planning` | `manufacturing.production-planning.read` |
| Work orders | `/manufacturing/work-orders` | `manufacturing.work-orders.read` |
| Material issue | `/manufacturing/material-issue` | `manufacturing.material-issue.read` |
| Consumption | `/manufacturing/consumption` | `manufacturing.consumption.read` |
| Scrap & wastage | `/manufacturing/scrap-and-wastage` | `manufacturing.scrap-and-wastage.read` |
| Finished goods | `/manufacturing/finished-goods` | `manufacturing.finished-goods.read` |
| Quality inspection | `/manufacturing/quality-inspection` | `manufacturing.quality-inspection.read` |
| WIP & costing | `/manufacturing/wip-and-costing` | `manufacturing.wip-and-costing.read` |
| Yield reports | `/manufacturing/yield-reports` | `manufacturing.yield-reports.read` |

## M16 — Supply Chain (P6)

Root: `/supply-chain`. Landed-cost allocation and custody tracking; no duplicate receipts.

| Submenu | Route | Read permission |
|---|---|---|
| Demand planning | `/supply-chain/demand-planning` | `supply-chain.demand-planning.read` |
| Distribution routes | `/supply-chain/distribution-routes` | `supply-chain.distribution-routes.read` |
| Dispatch | `/supply-chain/dispatch` | `supply-chain.dispatch.read` |
| Delivery tracking | `/supply-chain/delivery-tracking` | `supply-chain.delivery-tracking.read` |
| Fleet | `/supply-chain/fleet` | `supply-chain.fleet.read` |
| Shipment | `/supply-chain/shipment` | `supply-chain.shipment.read` |
| Import & LC | `/supply-chain/import-and-lc` | `supply-chain.import-and-lc.read` |
| Landed cost | `/supply-chain/landed-cost` | `supply-chain.landed-cost.read` |
| Supplier performance | `/supply-chain/supplier-performance` | `supply-chain.supplier-performance.read` |
| Proof of delivery | `/supply-chain/proof-of-delivery` | `supply-chain.proof-of-delivery.read` |

## M17 — HRM (P4)

Root: `/hrm`. Restricted employee data; separate identity and employment record.

| Submenu | Route | Read permission |
|---|---|---|
| Employees | `/hrm/employees` | `hrm.employees.read` |
| Departments & positions | `/hrm/departments-and-positions` | `hrm.departments-and-positions.read` |
| Recruitment | `/hrm/recruitment` | `hrm.recruitment.read` |
| Onboarding | `/hrm/onboarding` | `hrm.onboarding.read` |
| Attendance | `/hrm/attendance` | `hrm.attendance.read` |
| Shift roster | `/hrm/shift-roster` | `hrm.shift-roster.read` |
| Leave | `/hrm/leave` | `hrm.leave.read` |
| Performance | `/hrm/performance` | `hrm.performance.read` |
| Training | `/hrm/training` | `hrm.training.read` |
| Offboarding | `/hrm/offboarding` | `hrm.offboarding.read` |
| Employee portal | `/hrm/employee-portal` | `hrm.employee-portal.read` |

## M18 — Payroll (P4)

Root: `/payroll`. Locked run snapshots, confidential fields; no automatic disbursement.

| Submenu | Route | Read permission |
|---|---|---|
| Salary structures | `/payroll/salary-structures` | `payroll.salary-structures.read` |
| Pay periods | `/payroll/pay-periods` | `payroll.pay-periods.read` |
| Timesheet inputs | `/payroll/timesheet-inputs` | `payroll.timesheet-inputs.read` |
| Overtime | `/payroll/overtime` | `payroll.overtime.read` |
| Allowances | `/payroll/allowances` | `payroll.allowances.read` |
| Deductions | `/payroll/deductions` | `payroll.deductions.read` |
| Payroll runs | `/payroll/payroll-runs` | `payroll.payroll-runs.read` |
| Approval | `/payroll/approval` | `payroll.approval.read` |
| Payslips | `/payroll/payslips` | `payroll.payslips.read` |
| Disbursement export | `/payroll/disbursement-export` | `payroll.disbursement-export.read` |
| Payroll journal | `/payroll/payroll-journal` | `payroll.payroll-journal.read` |

## M19 — Project Management (P4)

Root: `/projects`. Dependency cycles prohibited; approved time/cost integration.

| Submenu | Route | Read permission |
|---|---|---|
| Projects | `/projects/projects` | `projects.projects.read` |
| Tasks | `/projects/tasks` | `projects.tasks.read` |
| Kanban | `/projects/kanban` | `projects.kanban.read` |
| Gantt | `/projects/gantt` | `projects.gantt.read` |
| Dependencies | `/projects/dependencies` | `projects.dependencies.read` |
| Milestones | `/projects/milestones` | `projects.milestones.read` |
| Timesheets | `/projects/timesheets` | `projects.timesheets.read` |
| Resources | `/projects/resources` | `projects.resources.read` |
| Project costs | `/projects/project-costs` | `projects.project-costs.read` |
| Client portal | `/projects/client-portal` | `projects.client-portal.read` |
| Project reports | `/projects/project-reports` | `projects.project-reports.read` |

## M20 — POS (P5)

Root: `/pos`. Atomic sale, stock and accounting; offline provisional receipts with reconciliation.

| Submenu | Route | Read permission |
|---|---|---|
| Registers | `/pos/registers` | `pos.registers.read` |
| Cashier sessions | `/pos/cashier-sessions` | `pos.cashier-sessions.read` |
| Checkout | `/pos/checkout` | `pos.checkout.read` |
| Barcode scan | `/pos/barcode-scan` | `pos.barcode-scan.read` |
| Discounts | `/pos/discounts` | `pos.discounts.read` |
| Receipts | `/pos/receipts` | `pos.receipts.read` |
| Returns | `/pos/returns` | `pos.returns.read` |
| Cash drawer | `/pos/cash-drawer` | `pos.cash-drawer.read` |
| Shift closing | `/pos/shift-closing` | `pos.shift-closing.read` |
| Offline queue | `/pos/offline-queue` | `pos.offline-queue.read` |
| Device settings | `/pos/device-settings` | `pos.device-settings.read` |

## M21 — eCommerce (P5)

Root: `/commerce`. Shared inventory, verified webhooks, tokenized payments, idempotent orders.

| Submenu | Route | Read permission |
|---|---|---|
| Stores | `/commerce/stores` | `commerce.stores.read` |
| Themes | `/commerce/themes` | `commerce.themes.read` |
| Catalog channels | `/commerce/catalog-channels` | `commerce.catalog-channels.read` |
| Product listings | `/commerce/product-listings` | `commerce.product-listings.read` |
| Cart & checkout | `/commerce/cart-and-checkout` | `commerce.cart-and-checkout.read` |
| Orders | `/commerce/orders` | `commerce.orders.read` |
| Payment events | `/commerce/payment-events` | `commerce.payment-events.read` |
| Fulfillment | `/commerce/fulfillment` | `commerce.fulfillment.read` |
| Shipping | `/commerce/shipping` | `commerce.shipping.read` |
| Returns | `/commerce/returns` | `commerce.returns.read` |
| Refunds | `/commerce/refunds` | `commerce.refunds.read` |
| Customer portal | `/commerce/customer-portal` | `commerce.customer-portal.read` |
| Coupons | `/commerce/coupons` | `commerce.coupons.read` |
| Seller portal | `/commerce/seller-portal` | `commerce.seller-portal.read` |
| Channel integrations | `/commerce/channel-integrations` | `commerce.channel-integrations.read` |

## M22 — Social Panel (P7)

Root: `/social`. Official permitted APIs only; separate publish approval; no fake engagement.

| Submenu | Route | Read permission |
|---|---|---|
| Connected accounts | `/social/connected-accounts` | `social.connected-accounts.read` |
| Content calendar | `/social/content-calendar` | `social.content-calendar.read` |
| Drafts | `/social/drafts` | `social.drafts.read` |
| Media assets | `/social/media-assets` | `social.media-assets.read` |
| Approval | `/social/approval` | `social.approval.read` |
| Publishing queue | `/social/publishing-queue` | `social.publishing-queue.read` |
| Campaigns | `/social/campaigns` | `social.campaigns.read` |
| Performance | `/social/performance` | `social.performance.read` |
| Moderation | `/social/moderation` | `social.moderation.read` |
| Consent & channel settings | `/social/consent-and-channel-settings` | `social.consent-and-channel-settings.read` |

## M23 — Unified Inbox (P7)

Root: `/inbox`. OAuth scopes, tenant mailbox isolation, human approval for sensitive sends.

| Submenu | Route | Read permission |
|---|---|---|
| Channels | `/inbox/channels` | `inbox.channels.read` |
| Conversations | `/inbox/conversations` | `inbox.conversations.read` |
| Assignment | `/inbox/assignment` | `inbox.assignment.read` |
| Templates | `/inbox/templates` | `inbox.templates.read` |
| Contacts | `/inbox/contacts` | `inbox.contacts.read` |
| Email | `/inbox/email` | `inbox.email.read` |
| Supported messaging | `/inbox/supported-messaging` | `inbox.supported-messaging.read` |
| AI drafts | `/inbox/ai-drafts` | `inbox.ai-drafts.read` |
| Response queue | `/inbox/response-queue` | `inbox.response-queue.read` |
| SLA | `/inbox/sla` | `inbox.sla.read` |
| Consent & retention | `/inbox/consent-and-retention` | `inbox.consent-and-retention.read` |

## M24 — Helpdesk (P4)

Root: `/helpdesk`. Ticket visibility by queue/customer; timed escalation and auditable replies.

| Submenu | Route | Read permission |
|---|---|---|
| Tickets | `/helpdesk/tickets` | `helpdesk.tickets.read` |
| Queues | `/helpdesk/queues` | `helpdesk.queues.read` |
| Categories | `/helpdesk/categories` | `helpdesk.categories.read` |
| Priorities | `/helpdesk/priorities` | `helpdesk.priorities.read` |
| SLA rules | `/helpdesk/sla-rules` | `helpdesk.sla-rules.read` |
| Escalation | `/helpdesk/escalation` | `helpdesk.escalation.read` |
| Knowledge base | `/helpdesk/knowledge-base` | `helpdesk.knowledge-base.read` |
| Customer portal | `/helpdesk/customer-portal` | `helpdesk.customer-portal.read` |
| Feedback | `/helpdesk/feedback` | `helpdesk.feedback.read` |
| Support reports | `/helpdesk/support-reports` | `helpdesk.support-reports.read` |

## M25 — Asset Management (P4)

Root: `/assets`. Depreciation schedule, approved journal and asset reconciliation.

| Submenu | Route | Read permission |
|---|---|---|
| Asset register | `/assets/asset-register` | `assets.asset-register.read` |
| Asset categories | `/assets/asset-categories` | `assets.asset-categories.read` |
| Acquisition | `/assets/acquisition` | `assets.acquisition.read` |
| Custody | `/assets/custody` | `assets.custody.read` |
| Depreciation | `/assets/depreciation` | `assets.depreciation.read` |
| Maintenance | `/assets/maintenance` | `assets.maintenance.read` |
| Transfers | `/assets/transfers` | `assets.transfers.read` |
| Disposal | `/assets/disposal` | `assets.disposal.read` |
| Asset reports | `/assets/asset-reports` | `assets.asset-reports.read` |

## M26 — Document Management (P4)

Root: `/documents`. Signed scoped access, malware checks, legal hold and deletion policy.

| Submenu | Route | Read permission |
|---|---|---|
| Media library | `/documents/media-library` | `documents.media-library.read` |
| Folders | `/documents/folders` | `documents.folders.read` |
| Documents | `/documents/documents` | `documents.documents.read` |
| Versions | `/documents/versions` | `documents.versions.read` |
| Contracts | `/documents/contracts` | `documents.contracts.read` |
| Tags | `/documents/tags` | `documents.tags.read` |
| Sharing | `/documents/sharing` | `documents.sharing.read` |
| Retention | `/documents/retention` | `documents.retention.read` |
| Upload quarantine | `/documents/upload-quarantine` | `documents.upload-quarantine.read` |
| Document audit | `/documents/document-audit` | `documents.document-audit.read` |

## M27 — Workflow Automation (P7)

Root: `/automation`. Versioned definitions, bounded retries, signed events and kill switch.

| Submenu | Route | Read permission |
|---|---|---|
| Workflow builder | `/automation/workflow-builder` | `automation.workflow-builder.read` |
| Triggers | `/automation/triggers` | `automation.triggers.read` |
| Conditions | `/automation/conditions` | `automation.conditions.read` |
| Actions | `/automation/actions` | `automation.actions.read` |
| Approval rules | `/automation/approval-rules` | `automation.approval-rules.read` |
| Schedules | `/automation/schedules` | `automation.schedules.read` |
| Execution logs | `/automation/execution-logs` | `automation.execution-logs.read` |
| Retries & DLQ | `/automation/retries-and-dlq` | `automation.retries-and-dlq.read` |
| Secrets references | `/automation/secrets-references` | `automation.secrets-references.read` |
| Integration registry | `/automation/integration-registry` | `automation.integration-registry.read` |

## M28 — Reports & BI (P3)

Root: `/reports`. Read models trace to ledger; exports obey row/field access.

| Submenu | Route | Read permission |
|---|---|---|
| Report catalog | `/reports/report-catalog` | `reports.report-catalog.read` |
| MIS | `/reports/mis` | `reports.mis.read` |
| Report builder | `/reports/report-builder` | `reports.report-builder.read` |
| Saved filters | `/reports/saved-filters` | `reports.saved-filters.read` |
| KPI dictionary | `/reports/kpi-dictionary` | `reports.kpi-dictionary.read` |
| Scheduled reports | `/reports/scheduled-reports` | `reports.scheduled-reports.read` |
| Exports | `/reports/exports` | `reports.exports.read` |
| Data lineage | `/reports/data-lineage` | `reports.data-lineage.read` |
| Reconciliation | `/reports/reconciliation` | `reports.reconciliation.read` |
| Consolidated reports | `/reports/consolidated-reports` | `reports.consolidated-reports.read` |

## M29 — Add-ons Manager (P9)

Root: `/addons`. Signed/reviewed add-ons; disable does not erase history.

| Submenu | Route | Read permission |
|---|---|---|
| Module catalog | `/addons/module-catalog` | `addons.module-catalog.read` |
| Installed modules | `/addons/installed-modules` | `addons.installed-modules.read` |
| Dependencies | `/addons/dependencies` | `addons.dependencies.read` |
| Entitlements | `/addons/entitlements` | `addons.entitlements.read` |
| Feature flags | `/addons/feature-flags` | `addons.feature-flags.read` |
| Connectors | `/addons/connectors` | `addons.connectors.read` |
| Upgrade previews | `/addons/upgrade-previews` | `addons.upgrade-previews.read` |
| Health | `/addons/health` | `addons.health.read` |
| License registry | `/addons/license-registry` | `addons.license-registry.read` |

## M30 — SaaS Administration (P9)

Root: `/platform`. Separate platform billing from tenant books; audited support, no default data access.

| Submenu | Route | Read permission |
|---|---|---|
| Platform dashboard | `/platform/platform-dashboard` | `platform.platform-dashboard.read` |
| Tenant lifecycle | `/platform/tenant-lifecycle` | `platform.tenant-lifecycle.read` |
| Plans | `/platform/plans` | `platform.plans.read` |
| Subscriptions | `/platform/subscriptions` | `platform.subscriptions.read` |
| Usage metering | `/platform/usage-metering` | `platform.usage-metering.read` |
| SaaS billing | `/platform/saas-billing` | `platform.saas-billing.read` |
| Support access | `/platform/support-access` | `platform.support-access.read` |
| System health | `/platform/system-health` | `platform.system-health.read` |
| Security & audit | `/platform/security-and-audit` | `platform.security-and-audit.read` |
| Backup & recovery | `/platform/backup-and-recovery` | `platform.backup-and-recovery.read` |
| Settings | `/platform/settings` | `platform.settings.read` |
| Custom domains | `/platform/custom-domains` | `platform.custom-domains.read` |

## Dependencies
M01/M02/M03 foundation; M09/M11 required before M10; M06/M07/M08/M12/M13/M14/M28 depend on M09/M10/M11 as applicable; M05 after foundation; M17 before M18; M19/M24/M26 after foundation; M25 after M11; M20/M21 after M06/M07/M10/M12/M14; M15/M16 after M08/M10/M11; M04/M22/M23/M27 require policy/audit and relevant modules; M29/M30 require foundation and enforcement. Validate dependency graph by feature (service-only sales do not require stock reservation). No tenant entitlement overrides a permission denial.
