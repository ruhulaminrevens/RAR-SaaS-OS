# Database architecture and logical ERD
PostgreSQL logical specification, not executable migrations. Final physical DDL, indexes and RLS tests generated per task after ADR-001. UUID IDs; UTC timestamps plus business date and configured zone; decimal numeric for currency/qty, no floating point. Tenant-owned tables have tenant_id NOT NULL, company_id where legal entity specific, composite unique keys and composite tenant/company FKs; even globally unique IDs do not replace tenant FK checks. Global catalogs separate. Soft-delete master records only when allowed; immutable posted rows with explicit reversals. Money numeric(20,4), quantity numeric(20,6) proposed with currency/unit rounding validated; base and transaction currencies, locked FX rate and rounding lines. Index leading tenant/entity/filter columns; paginate; no raw cross-tenant query. Encrypt sensitive fields/backup and restrict keys.

## Core relationships
```mermaid
erDiagram
 TENANT ||--o{ COMPANY : owns
 COMPANY ||--o{ BRANCH : has
 COMPANY ||--o{ FISCAL_PERIOD : defines
 TENANT ||--o{ MEMBERSHIP : scopes
 USER ||--o{ MEMBERSHIP : joins
 MEMBERSHIP ||--o{ ROLE_ASSIGNMENT : receives
 ROLE ||--o{ ROLE_ASSIGNMENT : assigned
 ROLE ||--o{ ROLE_PERMISSION : grants
 PERMISSION ||--o{ ROLE_PERMISSION : maps
 TENANT ||--o{ PARTY : owns
 TENANT ||--o{ PRODUCT : owns
 COMPANY ||--o{ WAREHOUSE : owns
 PRODUCT ||--o{ SKU : variants
 COMPANY ||--o{ ACCOUNT : owns
 COMPANY ||--o{ JOURNAL : books
 JOURNAL ||--|{ JOURNAL_LINE : contains
 ACCOUNT ||--o{ JOURNAL_LINE : receives
 COMPANY ||--o{ SALES_ORDER : records
 PARTY ||--o{ SALES_ORDER : buys
 SALES_ORDER ||--|{ SALES_ORDER_LINE : contains
 SKU ||--o{ SALES_ORDER_LINE : references
 SALES_ORDER ||--o{ FULFILLMENT : ships
 FULFILLMENT ||--o{ STOCK_MOVEMENT : issues
 WAREHOUSE ||--o{ STOCK_MOVEMENT : stores
 SKU ||--o{ STOCK_MOVEMENT : changes
 COMPANY ||--o{ INVOICE : issues
 INVOICE ||--|{ INVOICE_LINE : contains
 PARTY ||--o{ INVOICE : billed
 COMPANY ||--o{ PAYMENT : records
 PAYMENT ||--o{ PAYMENT_ALLOCATION : allocates
 INVOICE ||--o{ PAYMENT_ALLOCATION : settles
 PARTY ||--o{ PURCHASE_ORDER : supplies
 PURCHASE_ORDER ||--|{ PURCHASE_ORDER_LINE : contains
 PURCHASE_ORDER ||--o{ GOODS_RECEIPT : received
 GOODS_RECEIPT ||--o{ STOCK_MOVEMENT : creates
 GOODS_RECEIPT ||--o{ RECEIPT_BILL_MATCH : matched
 INVOICE ||--o{ RECEIPT_BILL_MATCH : matches
 SKU ||--o{ BOM_REVISION : produces
 BOM_REVISION ||--|{ BOM_LINE : consumes
 BOM_REVISION ||--o{ WORK_ORDER : snapshots
 WORK_ORDER ||--o{ STOCK_MOVEMENT : posts
```
Invoice type distinguishes customer/supplier; multi-order/invoice relationships via document_links and line links, including partial receipts. Journal references source document/event and reversal; stock movement carries source_line_id and cost layer. Work order posts actual consumption/output/scrap with links to costing journals.

## Domain extensions
```mermaid
erDiagram
 COMPANY ||--o{ EMPLOYEE : employs
 EMPLOYEE ||--o{ ATTENDANCE : logs
 EMPLOYEE ||--o{ LEAVE_REQUEST : requests
 COMPANY ||--o{ PAYROLL_RUN : processes
 PAYROLL_RUN ||--|{ PAYROLL_ITEM : contains
 EMPLOYEE ||--o{ PAYROLL_ITEM : paid
 PARTY ||--o{ DEAL : owns
 DEAL ||--o{ ACTIVITY : tracks
 COMPANY ||--o{ PROJECT : runs
 PROJECT ||--o{ TASK : contains
 TASK ||--o{ TIMESHEET : tracks
 COMPANY ||--o{ POS_SESSION : operates
 POS_SESSION ||--o{ SALES_ORDER : captures
 COMPANY ||--o{ STORE : operates
 STORE ||--o{ CHANNEL_ORDER : receives
 SALES_ORDER ||--o{ CHANNEL_ORDER : maps
 PARTY ||--o{ TICKET : raises
 TICKET ||--o{ TICKET_MESSAGE : contains
 TENANT ||--o{ CONVERSATION : owns
 CONVERSATION ||--o{ MESSAGE : contains
 TENANT ||--o{ SOCIAL_ACCOUNT : connects
 SOCIAL_ACCOUNT ||--o{ SOCIAL_POST : publishes
 TENANT ||--o{ DOCUMENT : owns
 DOCUMENT ||--o{ DOCUMENT_VERSION : versions
 TENANT ||--o{ WORKFLOW : defines
 WORKFLOW ||--o{ WORKFLOW_RUN : executes
 TENANT ||--o{ AI_AGENT : configures
 AI_AGENT ||--o{ AI_RUN : executes
 AI_RUN ||--o{ AI_TOOL_CALL : requests
 TENANT ||--o{ APPROVAL_REQUEST : governs
 APPROVAL_REQUEST ||--o{ APPROVAL_DECISION : records
 TENANT ||--o{ AUDIT_EVENT : tracks
 TENANT ||--o{ OUTBOX_EVENT : emits
 TENANT ||--o{ INTEGRATION : connects
 INTEGRATION ||--o{ EXTERNAL_MAPPING : maps
 TENANT ||--o{ SUBSCRIPTION : holds
 PLAN ||--o{ SUBSCRIPTION : defines
```

## Logical table registry and required fields
Common tenant tables: id, tenant_id, company_id when applicable, created_at/by, updated_at/by, version, status where mutable. All FK targets include scope. Parent-child ownership enforced; indexes and FK actions reviewed. Domain-specific columns:
| Domain | Tables / key fields |
|---|---|
| Organization/access | tenants(slug,state), companies(base_currency,legal_name), branches(company,code), departments, cost_centers, memberships(user,tenant,state), membership_scopes(company,branch), roles, permissions, role_assignments, role_permissions, sessions, devices, service_accounts, invitations |
| Catalog/party | parties(type,code,name), party_company_settings(credit_limit,account), addresses, products(type), skus(product,code), barcodes, uoms, uom_conversions, categories, brands, price_lists, price_rules, tax_codes, tax_rule_versions |
| Sales/CRM | leads, contacts, deals(stage,party), activities, consent_records, quotations, quotation_lines, sales_orders(party,currency,totals), sales_order_lines(sku,qty,unit_price,tax_snapshot), fulfillments, fulfillment_lines, returns, return_lines, targets, commissions |
| Purchase | purchase_requisitions, rfqs, supplier_quotes, purchase_orders(party,terms), purchase_order_lines, goods_receipts, goods_receipt_lines, receipt_bill_matches(receipt_line,invoice_line,qty,amount), purchase_returns, document_links |
| Inventory | warehouses, bins, lots(expiry), serials, stock_movements(sku,warehouse,qty_signed,source_line,unit_cost), stock_cost_layers, stock_cost_allocations, stock_balances(projection), reservations(qty,expires), transfers/lines, stock_counts/lines, stock_adjustments/lines |
| Accounting | accounts(code,type,parent), fiscal_periods(start,end,state), journals(source_type,source_id,posting_date,reversal_of,currency), journal_lines(account,debit,credit,party,cost_center,fx), invoices(type,party,number,totals), invoice_lines, payments(method,amount), payment_allocations, bank_accounts, bank_statements, bank_statement_lines, reconciliations, reconciliation_matches, cheques, cash_sessions, budgets, budget_lines, expense_claims/lines, tax_transactions, intercompany_links |
| Manufacturing/supply | bom_revisions(sku,revision,yield), bom_lines(input_sku,qty), routings, routing_steps, work_centers, work_orders(bom_revision,planned_qty), material_issues/lines, production_outputs, scrap_entries, quality_inspections, shipments, shipment_lines, import_lcs, landed_costs, landed_cost_allocations, delivery_routes, proof_of_delivery |
| HR/payroll | employees, employment_contracts, shifts, attendance, leave_requests, salary_structures, salary_components, payroll_runs(period,state), payroll_items(employee,gross,net), payroll_item_lines(component,amount), payslips, recruitment_candidates, evaluations, training_records |
| Projects/helpdesk/assets | projects, tasks, task_dependencies, milestones, timesheets, project_costs, tickets, ticket_messages, sla_policies, knowledge_articles, assets, asset_events, depreciation_runs/lines, maintenance_jobs |
| POS/commerce | pos_registers, pos_sessions, pos_receipts, pos_tenders, stores, listings, carts/cart_lines, channel_orders(external_order_id), payment_events(provider,event_id), shipping_labels, coupons, refunds, seller_memberships |
| Social/inbox/docs | social_accounts, social_posts, post_publications, campaign_metrics, channels, conversations, messages(external_id), assignments, message_templates, documents, document_versions(object_key,hash,scan_status), document_acl, retention_policies |
| Workflow/AI/platform | workflows, workflow_versions, workflow_runs, workflow_steps, approval_requests(target_type,target_id,version,action_digest), approval_decisions, ai_agents, ai_policy_versions, ai_runs, ai_tool_calls, knowledge_sources, audit_events, outbox_events, inbox_events, idempotency_records, integrations, external_mappings, sync_operations, conflict_records, report_definitions, kpi_definitions, plans, plan_entitlements, subscriptions, usage_events, platform_invoices, module_entitlements |
Logical registry is domain-level baseline; each physical migration must specify complete columns, checks, indexes, FK cardinality, RLS, retention and rollback. No unconstrained polymorphic target writes: validate typed target and tenant within transaction or use typed FK link tables.

## Invariants
- Posted journal has >=2 lines, nonnegative debit/credit with exactly one side positive per line, balanced company base currency; enforce transactionally in posting procedure and deferred validation. Unique source event per company/posting purpose; immutable posted rows.
- Stock movement signed qty, normalized UOM and valuation; source uniqueness; reserve/consume under transactional locks; negative stock denied by default. Transfer pair and WIP costs reconcile; stock_balance is rebuildable projection.
- Invoice totals recompute server-side; allocations bounded by available payment and open invoice, currency explicit; partial payments/refunds supported, concurrency locks.
- Closed period no post/backdate except controlled reopening with approval and audit. Document sequences atomic per company/type/period; never reuse voided number.
- RLS tenant policies with WITH CHECK, separate worker/admin roles, authorization beyond RLS; test direct IDs, joins, reports, files, jobs. Tenant deletion uses legal hold/retention approval; audit tamper-evident and exportable.
