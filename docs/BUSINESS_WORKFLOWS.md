# Business workflows and posting rules
Illustrative perpetual inventory / accrual accounting; chart mappings, tax timing, FX and revenue recognition require finance approval. D=debit C=credit. Atomic domain write + journal + stock where required; external effects via outbox. Drafts do not book balances.

```mermaid
flowchart LR
 A[Requisition] --> B[Approved PO] --> C[GRN] --> D[Match supplier bill] --> E[Post payable] --> F[Approved payment] --> G[Reconcile]
 C --> H[Stock ledger]
 C --> I[GRNI journal]
 E --> J[General ledger]
 F --> J
```
| Flow | State, controls & accounting |
|---|---|
| Procure-to-pay | Requisition → RFQ → PO approval → partial GRN → 3-way match → supplier bill → approved payment → bank reconciliation. GRN D Inventory C GRNI; bill D GRNI + eligible input tax C AP, approved price/qty variance accounts; payment D AP C Bank. Service bill D Expense/asset + eligible tax C AP. Returns reverse quantity/cost and debit note; block unmatched excess. |
| Order-to-cash | Lead → quotation → approved order → reserve → ship → invoice → collection → reconcile. Shipment D COGS C Inventory when control transfers; invoice D AR C Revenue + output tax when earned; earlier shipment/invoice timing handled by approved clearing accounts. Receipt D Cash/Bank C AR after allocation; unapplied receipts use clearing/liability policy. Returns reverse revenue/tax and restore stock at appropriate cost only after accepted inspection. |
| Stock transfer/count | Request → approve → dispatch → in-transit → receive → variance investigation. Within legal entity no sales revenue; distinct warehouses and cost layers; intercompany transfer creates approved linked sale/purchase and elimination, never simple cross-company stock edit. Count adjustments post approved shrinkage/gain and stock entries. |
| Manufacturing | Approve BOM revision → release work order → issue raw material D WIP C Raw Inventory → actual consumption/scrap and overhead → QC → output D FG C WIP → close variance. Scrap/waste classified normal/abnormal by policy; approved variance journal. Lot trace, actual vs standard, no silent backflush. |
| Cash/Bank | Draft receipt/payment → submit → checker approval → post → cash close / statement import → match → variance review → lock. Cheque issue/receive, deposit, clear/bounce distinct; clearing accounts by policy; no duplicate bank posting. |
| POS | Open cashier shift → scan/price/tax → checkout/tender → atomic sale/stock/GL → receipt → return/refund approval → shift count → variance review. No offline final posting outside approved device/locale policy. |
| eCommerce | Checkout → order created → signed payment event or COD → reserve → pick/pack/ship → deliver → invoice/revenue policy → settlement reconciliation. Payment capture before revenue uses customer advance where appropriate; fee/net settlement reconciled separately. Refund linked to payment and return; retry safe. |
| Payroll | Freeze attendance → calculate components → HR review → independent finance approval → post D Salary/benefit expense C Payroll payable/withholding → approved disbursement D Payable C Bank → reconcile. No sensitive data in general reports. |
| Project/service | Proposal → project/tasks → approved timesheet/expense → billable milestone → invoice → AR collection; approved costs map to project/cost center. |
| Social/inbox/helpdesk | Draft → policy/consent check → human approval if external send/publish → queue → provider result → retry or DLQ → audit; ticket SLA and escalations; avoid duplicate messages. |
| Fixed assets | Approved acquisition → capitalization → depreciation D Expense C Accumulated depreciation → transfer/maintenance → disposal with gain/loss and approval. |
| Period close | Reconcile stock valuation to GL, AR/AP to control, bank, cash, taxes, payroll and intercompany → trial balance → approve adjustments → close → immutable reports. Reopen only with independent authorization. |

## Reference synthetic acceptance scenario
One tenant/company, BDT, no tax (test-only), weighted average. Opening cash 10,000 and equity 10,000. Buy 100 units at 50 on credit: GRN 5,000 and bill clears GRNI to AP 5,000. Sell/deliver 20 units at 80 on credit: revenue/AR 1,600, COGS 1,000, remaining inventory 4,000. Collect 1,000 and pay supplier 2,000: cash 9,000; AR 600; AP 3,000; profit 600; assets 13,600, liabilities + equity 13,600. Retry same events: no change. Return 2 accepted units from unpaid portion: credit AR 160, reverse COGS 100, inventory 4,100, AR 440, profit 540, cash 9,000, AP 3,000; assets 13,540 = liabilities+equity 13,540. Test period lock, invalid stock, cross-tenant IDs, duplicate receipt and reversal. This is expected fixture math, not executed application test. Since S230 it is also executed: `spec/fixtures/s230-reference-scenario.json` runs through the business posting engine in `apps/api/test/db/s230-posting.test.ts` (purchase/sales documents themselves arrive with S300/S310).

## Data migration
Inventory, parties, chart, balances, open documents import preview with mapping and source hash; rejected rows visible. Opening balances journal balanced and stock cost ties to GL; approval, staged import, idempotent batch, reconcile counts/sums, rollback before cutover, archive source. Never import into live company without authorized backup and signed mapping.
