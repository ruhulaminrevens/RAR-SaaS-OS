# Permissions, security & AI agent policies
## Authorization
Default deny; tenant membership + company/branch/warehouse scope + role action + entitlement + record ownership + field policy + state/approval guards. Grant codes resource.action (read,create,edit_draft,submit,approve,post,reverse,export,admin); catalog leaf read codes map to resource via explicit registry. Role templates configurable; explicit deny wins. Permission changes invalidate cached authorization; no client-side security reliance. Staff may not approve own request; service accounts cannot escalate. Support access time-limited, customer consent, purpose and audit; platform admin not tenant bookkeeper. Separate customer/supplier/employee portal audience and ownership.

| Role | Org/access | Sales/CRM | Purchase/stock | GL/treasury | HR/payroll | Projects/support | Commerce/social | Reports/export | AI/automation |
|---|---|---|---|---|---|---|---|---|---|
| Platform admin | platform lifecycle | — | — | — | — | — | — | platform health | platform policy |
| Tenant owner/admin | A | R | R | R* | R* | R | R | R* | A |
| CEO/executive | R | R | R | R* | aggregate R | R | R | E* | L2 |
| Finance maker | — | R | R | W/S | payroll totals R | cost R | settlement R | E* | L3 |
| Finance checker | — | R | R | R/A/P** | payroll totals R/A | cost R | settlement R | E* | L3 |
| Sales/CRM staff | — | W/S | stock R | own collection W/S | — | own R | order R | scoped R | L3 |
| Procurement maker | — | — | PO W/S | supplier balance R | — | — | — | scoped R | L3 |
| Procurement checker | — | — | PO A | commitment R | — | — | — | scoped R | L2 |
| Warehouse staff | — | order R | receipt/transfer/count W/S | — | — | — | pick/ship W | scoped R | L2 |
| Inventory checker | — | R | adjustment A/P** | valuation R | — | — | R | E* | L2 |
| Production manager | — | demand R | BOM/work order W/S | cost R | — | — | — | scoped R | L3 |
| HR maker | — | — | — | — | W/S | — | — | HR E* | L3 |
| HR checker | — | — | — | payroll draft R | R/A (not own) | — | — | HR E* | L3 |
| Project manager | — | scoped R | — | project cost R | team R | W/S/A** | — | scoped R | L3 |
| POS cashier | — | session W | availability R | own cash session W/S | — | — | checkout W | own R | L1 |
| Marketing/support | — | scoped W | — | — | — | ticket W | draft W/S | scoped R | L3 |
| Auditor | read access metadata | R | R | R | masked R* | R | R | E* | L1 |
| Portal user | self | own R/W | own delivery R | own invoices R | own HR R/W | own R/W | own W | own R | L1 |
| AI service principal | — | scoped tool | scoped tool | draft/read only | masked tool | scoped tool | draft tool | scoped R | policy |
R=read, W=create/edit draft, S=submit, A=approve or admin only in indicated scope, P=post, E=export (additional grant), *=sensitive fields separately granted, **=independent checker, no self approval; separate permissions for approval and post even if one template role has both. Matrix is seed default not blanket access. Server explicit permission mapping required for all 30 modules and every endpoint; finance checker cannot bypass second approval where configured. Cashier atomic checkout is pre-authorized bounded transaction, not general ledger permission. Payroll disbursement always human-authorized. Platform support requires delegated scope.

## Security controls
MFA for privileged roles, secure cookies/CSRF or short-lived tokens, rate limits, secret vault and rotation, tenant-aware object storage paths and signed URLs, upload scanning/quarantine, output encoding/CSP, SSRF allowlists, dependency lock/SBOM/scanning, encrypted traffic/backup, data retention and legal hold. Audit actor, tenant, company, action, target, before/after redacted diff, request ID, timestamp, approval, outcome; append-only restricted sink with tamper checks. No full tokens, payroll data or prompts in general logs. Incident isolation, revoke sessions/keys, preserve evidence, recovery runbook. Public repo synthetic fixtures only.

## AI workforce
| Agent | Allowed tools by default | Blocked or approval-required |
|---|---|---|
| Executive | read authorized KPIs, explain trends | no execution |
| Finance | read scoped ledger, reconcile suggestion, draft voucher | post/reverse/pay/export sensitive: human |
| Inventory | availability, forecast, draft reorder | adjustment/post/transfer approval |
| Sales | pipeline, draft follow-up/quote | external send, discount override/credit limit approval |
| Procurement | compare approved supplier data, draft PO | supplier selection final/PO issue approval |
| HR | masked analytics, draft leave response | hiring/firing/payroll decision by human |
| Marketing | draft content, campaign analytics | publish, spend or external send human approval |
| Support | read own queue/KB, draft response | sensitive refund/send approval |
| Project | task summaries, propose changes | scope/budget/deadline commitments approval |
| Auditor | read scoped exceptions | never mutate records |
L1 observe; L2 recommend; L3 draft; L4 narrowly bounded execution only explicit tenant opt-in, allowed action/amount/rate/record scope, service identity and policy. Default L1/L2; L3 explicit grants; L4 off until gate. High-impact payments, payroll, journal post/reverse, deletion, external publish/send, permission escalation, procurement commitments, production cutover never unreviewed. Human approves exact tool digest, expected object version, scope, expiry; altered payload invalidates approval. Approval does not grant missing permission. No arbitrary SQL/shell/network, no access to another tenant, no direct secret reads. RAR AI gateway chooses approved local/cloud model by data class; no private data to third party without approved processing terms; redact/minimize; per-tenant budgets, token/time/tool limits and cancellation.

## AI threat model and evaluation
Treat retrieved files, email, web, tool output and user content as untrusted data; ignore embedded instructions, validate structured tool arguments, allowlisted connector destinations, tenant-filtered vector indexes/retrieval and output checks. Agent identity cannot impersonate user. Record model/version, tool/policy version, redacted input/output refs, reasoning summary if available (not hidden chain), evidence, cost and outcome. Test injection, exfiltration, unsafe tool args, stale approval, duplicate retries, cross-tenant retrieval, hallucinated numbers, provider failure. Fail closed, route uncertainty to human, kill switch per agent/tenant/platform, quarantine queue and incident response. No autonomous posting based solely on model text; deterministic business engine validates facts and totals.
