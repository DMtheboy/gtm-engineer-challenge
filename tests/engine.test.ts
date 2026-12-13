/**
 * Unit tests for the CRM ↔ analytics join (no network, no database).
 * The join is the riskiest part of the engine: every product signal depends on it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchAccounts } from "../src/engine/match.ts";
import type { Account } from "../src/engine/crm.ts";
import type { Tenant } from "../src/engine/analytics.ts";

const acc = (id: string, name: string, domain: string | null): Account =>
  ({ id, name, domain, stage: "customer" }) as Account;
const ten = (id: string, name: string, domain: string | null, billingEmail: string | null = null): Tenant =>
  ({ id, name, domain, billingEmail, ownerEmail: null }) as Tenant;

test("domain match is high confidence, even when the id numbers differ", () => {
  const { byAccount } = matchAccounts([acc("acc_012", "CrestlineMedical Healthcare", "crestlinemedical.example")],
    [ten("cust_013", "crestlinemedical-prod", "crestlinemedical.example")]);
  assert.deepEqual(byAccount.get("acc_012"), { tenantIds: ["cust_013"], confidence: "high", how: "domain match", sharedWith: [] });
});

test("billing-email domain counts as a domain match when the tenant has no domain", () => {
  const { byAccount } = matchAccounts([acc("acc_1", "Aspen Community", "aspencommunity.example")],
    [ten("cust_9", "aspen-eu", null, "billing@aspencommunity.example")]);
  assert.equal(byAccount.get("acc_1")!.confidence, "high");
});

test("name-only match (no CRM domain) is medium, with legal suffixes stripped", () => {
  const { byAccount } = matchAccounts([acc("acc_2", "SolsticeIntegrated Inc", null)],
    [ten("cust_2", "solsticeintegrated-prod", null)]);
  assert.equal(byAccount.get("acc_2")!.confidence, "medium");
  assert.deepEqual(byAccount.get("acc_2")!.tenantIds, ["cust_2"]);
});

test("two CRM records resolving to one tenant are flagged ambiguous and point at each other", () => {
  const { byAccount } = matchAccounts(
    [acc("acc_047", "LakeviewMen Group", "lakeviewmen.example"), acc("acc_010", "LakeviewMen LLC", "lakeviewmen.example")],
    [ten("cust_50", "lakeviewmen-prod", "lakeviewmen.example")]);
  assert.equal(byAccount.get("acc_047")!.confidence, "ambiguous");
  assert.deepEqual(byAccount.get("acc_047")!.sharedWith, ["acc_010"]);
  assert.deepEqual(byAccount.get("acc_010")!.sharedWith, ["acc_047"]);
});

test("no plausible tenant gives confidence none rather than a guess", () => {
  const { byAccount, byTenant } = matchAccounts([acc("acc_3", "SageMedGroup North", "sagemednorth.example")],
    [ten("cust_3", "pinnacle-prod", "pinnacle.example")]);
  assert.equal(byAccount.get("acc_3")!.confidence, "none");
  assert.equal(byTenant.get("cust_3"), undefined); // the orphan tenant stays unowned, surfaced as hidden pipeline
});
