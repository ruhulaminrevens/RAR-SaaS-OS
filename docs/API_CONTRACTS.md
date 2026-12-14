# API & event contracts — proposed v1
All routes below are relative to /api/v1. HTTPS JSON, OpenAPI 3.1 generated from reviewed schemas at implementation. No direct client DB writes for financial, inventory, payroll or privileged actions. Auth via approved OIDC/session mechanism; request tenant/company context validated from membership, never trusted header alone. Platform endpoints use separate audience. Header X-Request-ID (server generated if absent), Idempotency-Key required on state-changing POST commands, If-Match required on mutable updates. UUID IDs. Server computes price/tax/total/status; decimal strings and ISO 8601 timestamps; date-only business dates. Pagination cursor/limit max 100 default 25, allowlisted filters/sort, stable ordering. Field-level output masking, no secrets or stack traces.
Success: 200 read/update, 201 create, 202 accepted durable job (job id), 204 no content. Errors RFC-style problem JSON {type,title,status,code,detail,requestId,errors:[{path,code,message}]} with 400 invalid, 401 unauthenticated, 403 forbidden, 404 inaccessible/nonexistent, 409 state/idempotency conflict, 412 stale version, 422 domain violation, 429 limit, 503 unavailable. Never leak cross-tenant existence. Repeat key+identical canonical payload returns prior result; different payload 409. Key scoped tenant/client/operation, durable for business retry window; external event IDs permanent per retention. Transactional dedup and outbox.

## Resource and command catalog
For each listed resource R, GET /R, GET /R/{id} and authorized POST /R (draft/master creation) and PATCH /R/{id} (allowed mutable fields only) where applicable; read-only projections or immutable records do not expose writes. Commands POST /R/{id}/actions/{verb} as listed. DELETE not exposed for posted records. Explicit permission resource.action plus scope/approval; no generic arbitrary-table endpoint.
| Domain | Resource paths | Commands / special contracts |
|---|---|---|
| M01 | dashboards, alerts, approval-inbox | GET /dashboards/{id}/metrics; alert acknowledge |
| M02 | companies, branches, departments, cost-centers, fiscal-settings | activate/archive, switch context POST /session/context |
| M03 | users, memberships, roles, permissions, invitations, sessions, devices | invite, accept, revoke, assign, rotate; separate MFA flow |
| M04 | ai/agents, ai/runs, ai/policies, ai/tool-calls | run, cancel, propose, approve via approval service; tool executions scoped |
| M05 | crm/leads, crm/contacts, crm/deals, crm/activities, parties | convert, advance-stage, merge-with-review |
| M06 | quotations, sales-orders, fulfillments, sales-returns | submit, approve, reserve, release, ship, cancel, receive-return |
| M07 | invoices, credit-notes, debit-notes, receipts | issue, post, reverse, allocate; PDF download scoped |
| M08 | requisitions, rfqs, supplier-quotes, purchase-orders, goods-receipts, purchase-returns, bill-matches | submit, approve, receive, match, post, return |
| M09 | products, skus, uoms, categories, brands, price-lists | activate, archive, import-preview, import-apply |
| M10 | warehouses, stock-movements (read), stock-balances (read), reservations, transfers, stock-counts, adjustments | reserve, release, dispatch, receive, approve-adjustment, post |
| M11 | accounts, fiscal-periods, journals, journal-lines (read), financial-reports (read) | submit, approve, post, reverse, close, reopen |
| M12 | payments, allocations, bank-accounts, bank-statements, reconciliations, cheques, cash-sessions | allocate, approve, post, reverse, clear, bounce, close, reconcile |
| M13 | budgets, expense-claims, forecasts, credit-policies | approve, publish-version, reimburse |
| M14 | tax-rules, tax-codes, tax-reports (read) | validate, approve-version, export; no automatic filing |
| M15 | bom-revisions, routings, work-orders, material-issues, production-outputs, scrap-entries, inspections | release, issue, record-consumption, inspect, complete, close |
| M16 | shipments, delivery-routes, import-lcs, landed-costs | dispatch, confirm-delivery, allocate, post |
| M17 | employees, shifts, attendance, leave-requests, employment-contracts | clock-in/out, submit, approve, terminate |
| M18 | payroll-runs, salary-structures, payslips (read) | calculate, review, approve, post, export-disbursement |
| M19 | projects, tasks, milestones, timesheets | transition, assign, approve-time, close |
| M20 | pos/registers, pos/sessions, pos/sales, pos/returns | open, checkout, void-draft, return, close; checkout atomic |
| M21 | stores, listings, carts, commerce/orders, refunds, coupons | checkout, reserve, fulfill, approve-refund; signed provider webhook |
| M22 | social/accounts, social/posts, social/campaigns | connect, draft, approve, schedule, publish, disconnect |
| M23 | inbox/channels, inbox/conversations, inbox/messages | assign, draft, approve-send, send, close |
| M24 | tickets, sla-policies, knowledge-articles | assign, escalate, resolve, reopen |
| M25 | assets, depreciation-runs, maintenance-jobs | acquire, transfer, approve-depreciation, dispose |
| M26 | documents, document-versions, folders | upload-init, scan, publish-version, share, revoke, archive |
| M27 | workflows, workflow-runs, approval-requests | validate, activate-version, execute, retry, cancel, decide |
| M28 | reports, kpis, exports | run, export, schedule; long jobs 202 |
| M29 | modules, entitlements, integrations | preview-enable, enable, disable, upgrade-preview, disconnect |
| M30 | platform/tenants, platform/plans, platform/subscriptions, platform/usage | onboard, suspend, resume, export, terminate; separate platform permissions |
Cross-cutting GET /jobs/{id}, POST /sync/batches, GET /sync/conflicts, POST /sync/conflicts/{id}/actions/resolve, POST /webhooks/{provider}/{connectionId} (provider signature, dedup, timestamp; no normal session), GET /audit-events. All listed resources require explicit per-operation schema and tests before implementation; this is contract baseline, not complete generated OpenAPI.

## Concrete payload shapes
Create sales order POST /sales-orders:
```json
{"companyId":"<uuid>","partyId":"<uuid>","currency":"BDT","businessDate":"2026-12-14","lines":[{"skuId":"<uuid>","warehouseId":"<uuid>","quantity":"2.000000","uomId":"<uuid>"}]}
```
201 returns {id,version,status:"draft",totals:{net,tax,gross,currency},lines:[{id,skuId,quantity,unitPrice,taxAmount}],createdAt}. Price override requires separate permission and reason. Submit/approve/reserve use {expectedVersion,reason?}; ship uses {expectedVersion,lines:[{orderLineId,warehouseId,lotId?,quantity}]}. Partial shipment valid; stock reservation and availability checked. Invoice post command {expectedVersion,approvalId,businessDate}; response {id,status:"posted",journalId,documentNumber,version}. Payment POST /payments {companyId,partyId,method,currency,amount,businessDate,bankAccountId?}; allocate command {expectedVersion,allocations:[{invoiceId,amount}]}. No caller-supplied journal IDs or totals.
Manual journal draft {companyId,businessDate,currency,description,lines:[{accountId,debit,credit,costCenterId?,partyId?}]}; approval and post distinct, balance/base FX verified. Reverse {expectedVersion,reason,businessDate,approvalId}. Stock adjustment draft {companyId,warehouseId,reason,lines:[{skuId,lotId?,quantityDelta}]}; valuation computed; approval required.
AI tool proposal {agentId,toolId,arguments,contextRefs,policyVersion}; approval bound to digest of exact arguments, principal, scope, object versions and expiry. No arbitrary SQL. Sync batch {deviceId,operations:[{operationId,sequence,entityType,action,baseVersion,payload,occurredAt}]}; response per operation accepted/duplicate/conflict/rejected with serverRef, version and reason; retry safe.

## Events
Envelope {eventId,eventType,schemaVersion,tenantId,companyId,aggregateType,aggregateId,aggregateVersion,occurredAt,correlationId,causationId,payload}; no credentials, no unnecessary PII. At-least-once; inbox dedup consumer+eventId, ordered per aggregate where required, retries exponential bounded, DLQ and replay with operator approval. Atomic outbox transaction with business write. Version additive; breaking event schema new version.
| Event | Producer → consumer | Required payload |
|---|---|---|
| sales.order.approved.v1 | Sales → inventory/credit | orderId, line refs, companyId |
| inventory.reserved.v1 | Stock → sales | reservationId, orderLineId, qty |
| sales.fulfilled.v1 | Fulfillment → invoice/BI | fulfillmentId, line refs, movementIds |
| purchase.received.v1 | Purchase → stock/finance | receiptId, movementIds, PO refs |
| finance.journal.posted.v1 | Ledger → reporting | journalId, sourceId, postingDate |
| invoice.posted.v1 | Invoice → AR/AP, BI | invoiceId, journalId, total,currency |
| payment.allocated.v1 | Treasury → AR/AP | paymentId, allocations |
| manufacturing.completed.v1 | Production → stock/finance/BI | workOrderId, outputIds, cost refs |
| payroll.approved.v1 | Payroll → finance draft | runId, approved aggregate totals; no payslip PII |
| commerce.payment.confirmed.v1 | Gateway → commerce/finance | providerEventId, orderId, amount,currency |
| approval.decided.v1 | Approval → owning domain | approvalId,targetId,decision,digest |
| workflow.run.failed.v1 | Worker → ops | runId, safe error code |
Consumer never posts duplicate journals or stock from an event if producer already posted atomically. Contracts require schema validation, negative authorization, idempotency, replay, concurrency and version tests. 
