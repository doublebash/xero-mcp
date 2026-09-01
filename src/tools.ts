import { defineTools, ToolError } from "@bashco/mcp-toolkit";
import { z } from "zod";
import {
  sanitizeAccountList,
  sanitizeBankTransaction,
  sanitizeBankTransactionList,
  sanitizeContact,
  sanitizeContactList,
  sanitizeInvoice,
  sanitizeInvoiceList,
  sanitizeOrganisation,
  sanitizePayment,
  sanitizeReport,
} from "./sanitize.js";
import type { Env } from "./types.js";
import { xeroGet, xeroPost, xeroPut } from "./xero.js";

// ── Constants ──────────────────────────────────────────────────────────────────

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidString = z.string().regex(UUID_REGEX, "must be a UUID");

const VALID_INVOICE_TYPES = ["ACCREC", "ACCPAY"] as const;
const VALID_INVOICE_STATUSES = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID", "VOIDED", "DELETED"] as const;
const VALID_LINE_AMOUNT_TYPES = ["Exclusive", "Inclusive", "NoTax"] as const;
type LineAmountType = (typeof VALID_LINE_AMOUNT_TYPES)[number];

// Xero AccountType values. Deduplicated — EQUITY, EXPENSE and REVENUE each appeared
// twice, which shipped duplicate options into the JSON schema the model reads.
//
// TODO(verify): "ASSET" is likely not a real Xero AccountType — Xero groups assets under
// CURRENT / FIXED / NONCURRENT / PREPAYMENT / INVENTORY and uses "Assets" only as a display
// category. Left in place pending a check against
// https://developer.xero.com/documentation/api/accounting/types — if confirmed invalid,
// drop it so the model can't pick a value Xero will always reject.
const ACCOUNT_TYPES = [
  "ASSET",
  "BANK",
  "CURRENT",
  "CURRLIAB",
  "DEPRECIATN",
  "DIRECTCOSTS",
  "EQUITY",
  "EXPENSE",
  "FIXED",
  "INVENTORY",
  "LIABILITY",
  "NONCURRENT",
  "OTHERINCOME",
  "OVERHEADS",
  "PAYG",
  "PAYGLIABILITY",
  "PREPAYMENT",
  "REVENUE",
  "SALES",
  "SUPERANNUATIONEXPENSE",
  "SUPERANNUATIONLIABILITY",
  "TERMLIABILITY",
  "WAGESEXPENSE",
] as const;

// ── Zod helpers ────────────────────────────────────────────────────────────────

// Shape check plus a real-calendar check. The regex alone accepts 9999-99-99 and
// 2025-02-30, which Xero rejects with an opaque upstream error — better to fail here
// with a message that names the actual problem.
const dateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .max(10)
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number) as [number, number, number];
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const parsed = new Date(Date.UTC(y, m - 1, d));
    // Round-trip guard catches month overflow (e.g. 2025-02-30 → 2025-03-02).
    return (
      parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d
    );
  }, "not a real calendar date");

const lineItemSchema = z.object({
  description: z.string().min(1).max(4000),
  unit_amount: z.number().finite(),
  quantity: z.number().finite().optional(),
  account_code: z.string().min(1).max(32).optional(),
  tax_type: z.string().min(1).max(32).optional(),
});
type LineItemInput = z.infer<typeof lineItemSchema>;

const addressInputSchema = z
  .object({
    line1: z.string().max(500).optional(),
    line2: z.string().max(500).optional(),
    line3: z.string().max(500).optional(),
    city: z.string().max(255).optional(),
    region: z.string().max(255).optional(),
    postcode: z.string().max(50).optional(),
    country: z.string().max(50).optional(),
  })
  .strict();
type AddressInput = z.infer<typeof addressInputSchema>;

// ── Helpers (preserved from v1) ────────────────────────────────────────────────

function normaliseLineAmountTypes(
  input: string | undefined,
  defaultValue: LineAmountType = "Exclusive",
): LineAmountType {
  if (input === undefined || input === "") return defaultValue;
  const raw = input.trim();
  const match = VALID_LINE_AMOUNT_TYPES.find((v) => v.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw ToolError.validation(
      `Invalid line_amount_types: "${raw}". Must be one of: ${VALID_LINE_AMOUNT_TYPES.join(", ")}.`,
    );
  }
  return match;
}

function todayUtc(): string {
  return new Date().toISOString().split("T")[0]!;
}

function contactRef(args: { contact_id?: string; contact_name?: string }): Record<string, string> {
  if (args.contact_id) return { ContactID: args.contact_id };
  if (args.contact_name) return { Name: args.contact_name };
  throw ToolError.validation("Either contact_id or contact_name is required");
}

function accountRef(
  args: { account_id?: string; account_code?: string },
  fieldName = "account",
): Record<string, string> {
  if (args.account_id) return { AccountID: args.account_id };
  if (args.account_code) return { Code: args.account_code };
  throw ToolError.validation(`Either ${fieldName}_id or ${fieldName}_code is required`);
}

function mapLineItem(item: LineItemInput): Record<string, unknown> {
  const li: Record<string, unknown> = {
    Description: item.description,
    UnitAmount: item.unit_amount,
  };
  if (item.quantity !== undefined) li.Quantity = item.quantity;
  if (item.account_code !== undefined) li.AccountCode = item.account_code;
  if (item.tax_type !== undefined) li.TaxType = item.tax_type;
  return li;
}

// ── Name-filter sanitisation (defence in depth) ────────────────────────────────
// listContacts builds a Xero where-clause from the `name` arg. We strip characters
// that have meaning to Xero's query DSL so even an LLM-injected value can't break out.
// Backslash is stripped too: without it a trailing "\" yields Name.Contains("abc\"),
// where the escaped quote leaves the string unterminated and Xero 400s the whole query.
// Not an injection path (every operator character is already removed) but it turns a
// legitimate search for a name ending in a backslash into an opaque upstream error.
function safeNameFilter(value: string): string {
  return value.replace(/["()&|=<>\\]/g, "").slice(0, 100);
}

// ── Per-tool implementations ───────────────────────────────────────────────────

async function getOrganisationImpl(env: Env): Promise<string> {
  const data = (await xeroGet("/Organisations", env)) as { Organisations?: unknown[] };
  const org = data.Organisations?.[0];
  if (!org) return "No organisation found.";
  return JSON.stringify(sanitizeOrganisation(org), null, 2);
}

async function listContactsImpl(
  env: Env,
  args: { name?: string; page?: number },
): Promise<string> {
  const params: Record<string, string> = { page: String(args.page ?? 1) };
  if (args.name) params["where"] = `Name.Contains("${safeNameFilter(args.name)}")`;
  const data = (await xeroGet("/Contacts", env, params)) as { Contacts?: unknown[] };
  const contacts = data.Contacts ?? [];
  if (!contacts.length) return "No contacts found.";
  return JSON.stringify(sanitizeContactList(contacts), null, 2);
}

async function getContactImpl(env: Env, args: { contact_id: string }): Promise<string> {
  const data = (await xeroGet(`/Contacts/${encodeURIComponent(args.contact_id)}`, env)) as {
    Contacts?: unknown[];
  };
  const contact = data.Contacts?.[0];
  if (!contact) return "Contact not found.";
  return JSON.stringify(sanitizeContact(contact), null, 2);
}

// Xero treats IsCustomer/IsSupplier as read-only derived state: a contact becomes a
// customer when the first ACCREC document (invoice, credit note, prepayment, overpayment)
// is raised against them, and a supplier on the first ACCPAY one. Posting the flags is
// silently ignored, so we do not send them — otherwise the read-back returns false and
// looks like a failed write.
async function createContactImpl(
  env: Env,
  args: {
    name: string;
    email?: string;
    phone?: string;
    account_number?: string;
    tax_number?: string;
    first_name?: string;
    last_name?: string;
    street_address?: AddressInput;
    billing_address?: AddressInput;
  },
): Promise<string> {
  const payload: Record<string, unknown> = {
    Name: args.name,
  };
  if (args.email) payload.EmailAddress = args.email;
  if (args.phone) payload.Phones = [{ PhoneType: "DEFAULT", PhoneNumber: args.phone }];
  if (args.account_number) payload.AccountNumber = args.account_number;
  if (args.tax_number) payload.TaxNumber = args.tax_number;
  if (args.first_name) payload.FirstName = args.first_name;
  if (args.last_name) payload.LastName = args.last_name;

  // No merge step here, unlike update: a new contact has no existing addresses to
  // preserve, so buildMergedAddress just maps the input onto Xero's field names.
  if (args.street_address !== undefined || args.billing_address !== undefined) {
    const addresses: Array<Record<string, string>> = [];
    if (args.street_address !== undefined) {
      addresses.push(buildMergedAddress("STREET", undefined, args.street_address));
    }
    if (args.billing_address !== undefined) {
      addresses.push(buildMergedAddress("POBOX", undefined, args.billing_address));
    }
    payload.Addresses = addresses;
  }

  const data = (await xeroPost("/Contacts", env, { Contacts: [payload] })) as {
    Contacts?: unknown[];
  };
  const contact = data.Contacts?.[0];
  if (!contact) return "Contact created but no data returned.";
  return `Contact created:\n${JSON.stringify(sanitizeContact(contact), null, 2)}`;
}

interface ExistingAddress {
  AddressType?: string;
  AddressLine1?: string;
  AddressLine2?: string;
  AddressLine3?: string;
  City?: string;
  Region?: string;
  PostalCode?: string;
  Country?: string;
}

interface ExistingPhone {
  PhoneType?: string;
  PhoneNumber?: string;
  PhoneAreaCode?: string;
  PhoneCountryCode?: string;
}

function buildMergedAddress(
  type: "STREET" | "POBOX",
  existing: ExistingAddress | undefined,
  input: AddressInput,
): Record<string, string> {
  const result: Record<string, string> = { AddressType: type };
  const setIfDefined = (key: string, value: string | undefined): void => {
    if (value !== undefined) result[key] = value;
  };
  setIfDefined("AddressLine1", input.line1 ?? existing?.AddressLine1);
  setIfDefined("AddressLine2", input.line2 ?? existing?.AddressLine2);
  setIfDefined("AddressLine3", input.line3 ?? existing?.AddressLine3);
  setIfDefined("City", input.city ?? existing?.City);
  setIfDefined("Region", input.region ?? existing?.Region);
  setIfDefined("PostalCode", input.postcode ?? existing?.PostalCode);
  setIfDefined("Country", input.country ?? existing?.Country);
  return result;
}

function preserveAddress(addr: ExistingAddress): Record<string, string> {
  const result: Record<string, string> = {};
  if (addr.AddressType !== undefined) result.AddressType = addr.AddressType;
  if (addr.AddressLine1 !== undefined) result.AddressLine1 = addr.AddressLine1;
  if (addr.AddressLine2 !== undefined) result.AddressLine2 = addr.AddressLine2;
  if (addr.AddressLine3 !== undefined) result.AddressLine3 = addr.AddressLine3;
  if (addr.City !== undefined) result.City = addr.City;
  if (addr.Region !== undefined) result.Region = addr.Region;
  if (addr.PostalCode !== undefined) result.PostalCode = addr.PostalCode;
  if (addr.Country !== undefined) result.Country = addr.Country;
  return result;
}

// ── Per-contact update serialisation ───────────────────────────────────────────
//
// `updateContact` is read-modify-write: it fetches the contact, merges the caller's
// fields over the existing phones/addresses, and writes the whole array back. Xero has
// no conditional-write primitive for contacts, so two overlapping updates that BOTH
// touch phones (or both touch addresses) will each merge against the same baseline and
// the second write silently discards the first.
//
// That is reachable in normal use because the model batches independent tool calls into
// a single request block. Chaining per contact_id makes those land in sequence, so each
// one merges against the previous one's result.
//
// Scope: this is an in-isolate chain. Cloudflare may route concurrent requests to
// different isolates, in which case the race is narrowed but not eliminated — fully
// closing it needs a Durable Object keyed by contact_id.
const contactUpdateChain = new Map<string, Promise<unknown>>();

function withContactLock<T>(contactId: string, fn: () => Promise<T>): Promise<T> {
  const previous = contactUpdateChain.get(contactId) ?? Promise.resolve();
  // `.then(fn, fn)` so a failed predecessor does not wedge the queue for this contact.
  const result = previous.then(fn, fn);
  const tail: Promise<unknown> = result
    .catch(() => undefined)
    .then(() => {
      // Only the current tail clears the entry, so the map cannot grow unbounded.
      if (contactUpdateChain.get(contactId) === tail) contactUpdateChain.delete(contactId);
    });
  contactUpdateChain.set(contactId, tail);
  return result;
}

async function updateContactImpl(
  env: Env,
  args: {
    contact_id: string;
    name?: string;
    email?: string;
    phone?: string;
    account_number?: string;
    tax_number?: string;
    first_name?: string;
    last_name?: string;
    street_address?: AddressInput;
    billing_address?: AddressInput;
  },
): Promise<string> {
  return withContactLock(args.contact_id, () => updateContactUnlocked(env, args));
}

async function updateContactUnlocked(
  env: Env,
  args: {
    contact_id: string;
    name?: string;
    email?: string;
    phone?: string;
    account_number?: string;
    tax_number?: string;
    first_name?: string;
    last_name?: string;
    street_address?: AddressInput;
    billing_address?: AddressInput;
  },
): Promise<string> {
  const hasUpdate =
    args.name !== undefined ||
    args.email !== undefined ||
    args.phone !== undefined ||
    args.account_number !== undefined ||
    args.tax_number !== undefined ||
    args.first_name !== undefined ||
    args.last_name !== undefined ||
    args.street_address !== undefined ||
    args.billing_address !== undefined;
  if (!hasUpdate) {
    throw ToolError.validation("No fields provided to update");
  }

  // Fetch first so we can merge instead of overwriting fields the caller did not supply.
  const existingResp = (await xeroGet(
    `/Contacts/${encodeURIComponent(args.contact_id)}`,
    env,
  )) as {
    Contacts?: Array<{ Phones?: ExistingPhone[]; Addresses?: ExistingAddress[] }>;
  };
  const existing = existingResp.Contacts?.[0];
  if (!existing) {
    throw ToolError.validation(`Contact ${args.contact_id} not found`);
  }

  const payload: Record<string, unknown> = { ContactID: args.contact_id };
  if (args.name !== undefined) payload.Name = args.name;
  if (args.email !== undefined) payload.EmailAddress = args.email;
  if (args.account_number !== undefined) payload.AccountNumber = args.account_number;
  if (args.tax_number !== undefined) payload.TaxNumber = args.tax_number;
  if (args.first_name !== undefined) payload.FirstName = args.first_name;
  if (args.last_name !== undefined) payload.LastName = args.last_name;

  if (args.phone !== undefined) {
    const preserved = (existing.Phones ?? [])
      .filter((p) => p.PhoneType !== "DEFAULT")
      .map((p) => {
        const phone: Record<string, string> = {};
        if (p.PhoneType !== undefined) phone.PhoneType = p.PhoneType;
        if (p.PhoneNumber !== undefined) phone.PhoneNumber = p.PhoneNumber;
        if (p.PhoneAreaCode !== undefined) phone.PhoneAreaCode = p.PhoneAreaCode;
        if (p.PhoneCountryCode !== undefined) phone.PhoneCountryCode = p.PhoneCountryCode;
        return phone;
      });
    preserved.push({ PhoneType: "DEFAULT", PhoneNumber: args.phone });
    payload.Phones = preserved;
  }

  if (args.street_address !== undefined || args.billing_address !== undefined) {
    const existingAddrs = existing.Addresses ?? [];
    const merged: Array<Record<string, string>> = [];

    // Preserve any address types we don't touch (rare for Xero contacts, but safe).
    for (const addr of existingAddrs) {
      if (addr.AddressType !== "STREET" && addr.AddressType !== "POBOX") {
        merged.push(preserveAddress(addr));
      }
    }

    const existingStreet = existingAddrs.find((a) => a.AddressType === "STREET");
    if (args.street_address !== undefined) {
      merged.push(buildMergedAddress("STREET", existingStreet, args.street_address));
    } else if (existingStreet) {
      merged.push(preserveAddress(existingStreet));
    }

    const existingPobox = existingAddrs.find((a) => a.AddressType === "POBOX");
    if (args.billing_address !== undefined) {
      merged.push(buildMergedAddress("POBOX", existingPobox, args.billing_address));
    } else if (existingPobox) {
      merged.push(preserveAddress(existingPobox));
    }

    payload.Addresses = merged;
  }

  await xeroPost(`/Contacts/${encodeURIComponent(args.contact_id)}`, env, {
    Contacts: [payload],
  });

  // Read-back verification — same path as get_contact so Hermes sees the merged result.
  const verifyResp = (await xeroGet(
    `/Contacts/${encodeURIComponent(args.contact_id)}`,
    env,
  )) as { Contacts?: unknown[] };
  const updated = verifyResp.Contacts?.[0];
  if (!updated) return "Contact updated but verification fetch returned no data.";
  return `Contact updated:\n${JSON.stringify(sanitizeContact(updated), null, 2)}`;
}

async function listAccountsImpl(env: Env, args: { type?: string }): Promise<string> {
  const params: Record<string, string> = {};
  if (args.type) params["where"] = `Type=="${args.type}"`;
  const data = (await xeroGet("/Accounts", env, params)) as { Accounts?: unknown[] };
  const accounts = data.Accounts ?? [];
  if (!accounts.length) return "No accounts found.";
  return JSON.stringify(sanitizeAccountList(accounts), null, 2);
}

async function listInvoicesImpl(
  env: Env,
  args: {
    type?: (typeof VALID_INVOICE_TYPES)[number];
    status?: (typeof VALID_INVOICE_STATUSES)[number];
    contact_id?: string;
    page?: number;
  },
): Promise<string> {
  const type = args.type ?? "ACCREC";
  const params: Record<string, string> = { page: String(args.page ?? 1) };
  const whereParts: string[] = [`Type=="${type}"`];
  if (args.status) whereParts.push(`Status=="${args.status}"`);
  if (args.contact_id) whereParts.push(`Contact.ContactID=Guid("${args.contact_id}")`);
  params["where"] = whereParts.join("&&");
  const data = (await xeroGet("/Invoices", env, params)) as { Invoices?: unknown[] };
  const invoices = data.Invoices ?? [];
  if (!invoices.length) return "No invoices found.";
  return JSON.stringify(sanitizeInvoiceList(invoices), null, 2);
}

async function getInvoiceImpl(env: Env, args: { invoice_id: string }): Promise<string> {
  const data = (await xeroGet(`/Invoices/${encodeURIComponent(args.invoice_id)}`, env)) as {
    Invoices?: unknown[];
  };
  const invoice = data.Invoices?.[0];
  if (!invoice) return "Invoice not found.";
  return JSON.stringify(sanitizeInvoice(invoice), null, 2);
}

async function createInvoiceImpl(
  env: Env,
  args: {
    contact_id: string;
    type?: (typeof VALID_INVOICE_TYPES)[number];
    line_items: LineItemInput[];
    line_amount_types?: string;
    date?: string;
    due_date?: string;
    invoice_number?: string;
    reference?: string;
    status?: "DRAFT" | "AUTHORISED";
  },
): Promise<string> {
  const payload: Record<string, unknown> = {
    Type: args.type ?? "ACCREC",
    Contact: { ContactID: args.contact_id },
    LineItems: args.line_items.map(mapLineItem),
    Status: args.status ?? "DRAFT",
    LineAmountTypes: normaliseLineAmountTypes(args.line_amount_types),
  };
  if (args.date) payload.Date = args.date;
  if (args.due_date) payload.DueDate = args.due_date;
  if (args.invoice_number) payload.InvoiceNumber = args.invoice_number;
  if (args.reference) payload.Reference = args.reference;

  const data = (await xeroPost("/Invoices", env, { Invoices: [payload] })) as {
    Invoices?: unknown[];
  };
  const invoice = data.Invoices?.[0];
  if (!invoice) return "Invoice created but no data returned.";
  return `Invoice created:\n${JSON.stringify(sanitizeInvoice(invoice), null, 2)}`;
}

async function updateInvoiceImpl(
  env: Env,
  args: {
    invoice_id: string;
    status?: (typeof VALID_INVOICE_STATUSES)[number];
    reference?: string;
    date?: string;
    due_date?: string;
    invoice_number?: string;
    line_items?: LineItemInput[];
    line_amount_types?: string;
  },
): Promise<string> {
  const payload: Record<string, unknown> = {};
  if (args.status) payload.Status = args.status;
  if (args.reference !== undefined) payload.Reference = args.reference;
  if (args.date) payload.Date = args.date;
  if (args.due_date) payload.DueDate = args.due_date;
  if (args.invoice_number) payload.InvoiceNumber = args.invoice_number;
  if (args.line_items !== undefined) {
    if (args.line_items.length === 0) {
      throw ToolError.validation("line_items must be non-empty when provided");
    }
    payload.LineItems = args.line_items.map(mapLineItem);
    if (args.line_amount_types !== undefined) {
      payload.LineAmountTypes = normaliseLineAmountTypes(args.line_amount_types);
    }
  } else if (args.line_amount_types !== undefined) {
    throw ToolError.validation(
      "line_amount_types can only be set when line_items are also being updated",
    );
  }
  if (Object.keys(payload).length === 0) {
    throw ToolError.validation("No fields provided to update");
  }
  const data = (await xeroPost(
    `/Invoices/${encodeURIComponent(args.invoice_id)}`,
    env,
    { Invoices: [payload] },
  )) as { Invoices?: unknown[] };
  const invoice = data.Invoices?.[0];
  if (!invoice) return "Invoice updated but no data returned.";
  return `Invoice updated:\n${JSON.stringify(sanitizeInvoice(invoice), null, 2)}`;
}

async function emailInvoiceImpl(env: Env, args: { invoice_id: string }): Promise<string> {
  await xeroPost(`/Invoices/${encodeURIComponent(args.invoice_id)}/Email`, env, {});
  return `Invoice ${args.invoice_id} sent. Xero used the contact's email address on file and the default invoice email template.`;
}

async function createPaymentImpl(
  env: Env,
  args: {
    invoice_id: string;
    amount: number;
    account_id?: string;
    account_code?: string;
    date?: string;
    reference?: string;
  },
): Promise<string> {
  const payment: Record<string, unknown> = {
    Invoice: { InvoiceID: args.invoice_id },
    Account: accountRef(args, "account"),
    Date: args.date ?? todayUtc(),
    Amount: args.amount,
  };
  if (args.reference) payment.Reference = args.reference;
  const data = (await xeroPut("/Payments", env, { Payments: [payment] })) as {
    Payments?: unknown[];
  };
  const created = data.Payments?.[0];
  if (!created) return "Payment created but no data returned.";
  return `Payment recorded:\n${JSON.stringify(sanitizePayment(created), null, 2)}`;
}

async function createBankTransactionImpl(
  env: Env,
  args: {
    type: "SPEND" | "RECEIVE";
    contact_id?: string;
    contact_name?: string;
    bank_account_id?: string;
    bank_account_code?: string;
    line_items: LineItemInput[];
    line_amount_types?: string;
    date?: string;
    reference?: string;
    is_reconciled?: boolean;
  },
): Promise<string> {
  for (const li of args.line_items) {
    if (!li.account_code) {
      throw ToolError.validation("Each line item requires an account_code");
    }
  }
  const payload: Record<string, unknown> = {
    Type: args.type,
    Contact: contactRef({
      ...(args.contact_id !== undefined ? { contact_id: args.contact_id } : {}),
      ...(args.contact_name !== undefined ? { contact_name: args.contact_name } : {}),
    }),
    BankAccount: accountRef(
      {
        ...(args.bank_account_id !== undefined ? { account_id: args.bank_account_id } : {}),
        ...(args.bank_account_code !== undefined ? { account_code: args.bank_account_code } : {}),
      },
      "bank_account",
    ),
    LineItems: args.line_items.map(mapLineItem),
    LineAmountTypes: normaliseLineAmountTypes(args.line_amount_types, "Inclusive"),
    Date: args.date ?? todayUtc(),
  };
  if (args.reference) payload.Reference = args.reference;
  if (args.is_reconciled === true) payload.IsReconciled = true;
  const data = (await xeroPut("/BankTransactions", env, { BankTransactions: [payload] })) as {
    BankTransactions?: unknown[];
  };
  const created = data.BankTransactions?.[0];
  if (!created) return "Bank transaction created but no data returned.";
  return `Bank transaction recorded:\n${JSON.stringify(sanitizeBankTransaction(created), null, 2)}`;
}

async function listBankTransactionsImpl(env: Env, args: { page?: number }): Promise<string> {
  const params: Record<string, string> = { page: String(args.page ?? 1) };
  const data = (await xeroGet("/BankTransactions", env, params)) as {
    BankTransactions?: unknown[];
  };
  const txns = data.BankTransactions ?? [];
  if (!txns.length) return "No bank transactions found.";
  return JSON.stringify(sanitizeBankTransactionList(txns), null, 2);
}

async function getProfitAndLossImpl(
  env: Env,
  args: { from_date?: string; to_date?: string },
): Promise<string> {
  const params: Record<string, string> = {};
  if (args.from_date) params["fromDate"] = args.from_date;
  if (args.to_date) params["toDate"] = args.to_date;
  const data = await xeroGet("/Reports/ProfitAndLoss", env, params);
  return sanitizeReport(data);
}

async function getBalanceSheetImpl(env: Env, args: { date?: string }): Promise<string> {
  const params: Record<string, string> = {};
  if (args.date) params["date"] = args.date;
  const data = await xeroGet("/Reports/BalanceSheet", env, params);
  return sanitizeReport(data);
}

// ── Zod schemas + dispatch via defineTools ─────────────────────────────────────

export const xeroTools = defineTools<Env>({
  get_organisation: {
    schema: z.object({}),
    description:
      "Get details about the connected Xero organisation (name, currency, tax number, financial year end).",
    handler: (env) => getOrganisationImpl(env),
  },

  list_contacts: {
    schema: z.object({
      name: z.string().min(1).max(200).optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List contacts (customers and suppliers) in Xero. Optionally filter by name (substring match). 100 per page.",
    handler: (env, args) => listContactsImpl(env, args),
  },

  get_contact: {
    schema: z.object({ contact_id: uuidString }),
    description:
      "Get full details for a single Xero contact by their ContactID (UUID). isCustomer/isSupplier are read-only fields Xero derives from invoice history, not settable attributes.",
    handler: (env, args) => getContactImpl(env, args),
  },

  create_contact: {
    // .strict() so the removed is_customer/is_supplier params fail loudly for any caller
    // still sending them. A non-strict object would strip them, which is how the original
    // bug read: the flag appeared to be accepted and the read-back said otherwise.
    schema: z
      .object({
        name: z.string().min(1).max(200),
        email: z.string().email().max(256).optional(),
        phone: z.string().min(1).max(64).optional(),
        account_number: z.string().min(1).max(64).optional(),
        tax_number: z.string().min(1).max(50).optional(),
        first_name: z.string().min(1).max(255).optional(),
        last_name: z.string().min(1).max(255).optional(),
        street_address: addressInputSchema.optional(),
        billing_address: addressInputSchema.optional(),
      })
      .strict(),
    description:
      "Create a new contact in Xero, including their address in the same call. first_name/last_name are Xero's separate person-name fields, used by invoice email templates; set them alongside name for individuals. street_address maps to Xero AddressType=STREET, billing_address to AddressType=POBOX. Note: a contact cannot be classified as a customer or supplier at creation time. Xero derives isCustomer/isSupplier from documents raised against the contact — isCustomer flips to true on their first sales invoice (ACCREC), isSupplier on their first bill (ACCPAY). Both come back false on a brand-new contact; that is expected, not a failed write, and there is no tool or Xero screen that sets them directly.",
    handler: (env, args) => createContactImpl(env, args),
  },

  update_contact: {
    schema: z.object({
      contact_id: uuidString,
      name: z.string().min(1).max(200).optional(),
      email: z.string().email().max(256).optional(),
      phone: z.string().min(1).max(64).optional(),
      account_number: z.string().min(1).max(64).optional(),
      tax_number: z.string().min(1).max(50).optional(),
      first_name: z.string().min(1).max(255).optional(),
      last_name: z.string().min(1).max(255).optional(),
      street_address: addressInputSchema.optional(),
      billing_address: addressInputSchema.optional(),
    }),
    description:
      "Update an existing Xero contact by contact_id. Only the fields you supply are changed; everything else (other phone types, the address type you didn't touch) is preserved by re-fetching first and merging. street_address maps to Xero AddressType=STREET; billing_address maps to AddressType=POBOX. Fields are set-only: supplying one overwrites it, but there is no way to clear a field back to empty. Returns the updated contact via a read-back fetch so the change can be verified.",
    handler: (env, args) => updateContactImpl(env, args),
  },

  list_accounts: {
    schema: z.object({
      type: z.enum(ACCOUNT_TYPES).optional(),
    }),
    description:
      "List the chart of accounts in Xero. Optionally filter by account type (REVENUE, EXPENSE, ASSET, LIABILITY, EQUITY, BANK, etc).",
    handler: (env, args) => listAccountsImpl(env, args),
  },

  list_invoices: {
    schema: z.object({
      type: z.enum(VALID_INVOICE_TYPES).optional(),
      status: z.enum(VALID_INVOICE_STATUSES).optional(),
      contact_id: uuidString.optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List invoices (ACCREC, money owed to you) or bills (ACCPAY, money you owe). Filter by status or contact. Defaults to ACCREC.",
    handler: (env, args) => listInvoicesImpl(env, args),
  },

  get_invoice: {
    schema: z.object({ invoice_id: uuidString }),
    description: "Get full details for a single invoice or bill by its InvoiceID (UUID).",
    handler: (env, args) => getInvoiceImpl(env, args),
  },

  create_invoice: {
    schema: z.object({
      contact_id: uuidString,
      type: z.enum(VALID_INVOICE_TYPES).optional(),
      line_items: z.array(lineItemSchema).min(1).max(200),
      line_amount_types: z.string().max(16).optional(),
      date: dateString.optional(),
      due_date: dateString.optional(),
      invoice_number: z.string().min(1).max(64).optional(),
      reference: z.string().min(1).max(256).optional(),
      status: z.enum(["DRAFT", "AUTHORISED"]).optional(),
    }),
    description:
      "Create a new invoice (ACCREC) or bill (ACCPAY) in Xero. line_amount_types defaults to Exclusive (GST added on top); use Inclusive when the unit_amount already includes GST.",
    handler: (env, args) => createInvoiceImpl(env, args),
  },

  update_invoice: {
    schema: z.object({
      invoice_id: uuidString,
      status: z.enum(VALID_INVOICE_STATUSES).optional(),
      reference: z.string().max(256).optional(),
      date: dateString.optional(),
      due_date: dateString.optional(),
      invoice_number: z.string().min(1).max(64).optional(),
      line_items: z.array(lineItemSchema).min(1).max(200).optional(),
      line_amount_types: z.string().max(16).optional(),
    }),
    description:
      "Update an existing invoice. This modifies existing data. Most common use: promote DRAFT → AUTHORISED. Also: void, change due date, replace line items.",
    handler: (env, args) => updateInvoiceImpl(env, args),
  },

  email_invoice: {
    schema: z.object({ invoice_id: uuidString }),
    description:
      "Email an AUTHORISED invoice to its contact using Xero's default email template. Drafts cannot be emailed. Requires the contact to have an EmailAddress.",
    handler: (env, args) => emailInvoiceImpl(env, args),
  },

  create_payment: {
    schema: z.object({
      invoice_id: uuidString,
      amount: z.number().finite().positive().max(1_000_000_000),
      account_id: uuidString.optional(),
      account_code: z.string().min(1).max(32).optional(),
      date: dateString.optional(),
      reference: z.string().min(1).max(256).optional(),
    }),
    description:
      "Record a customer payment received against an invoice. Marks the invoice as PAID and posts the amount to the specified bank account so Xero's reconciliation queue auto-matches the bank line.",
    handler: (env, args) => createPaymentImpl(env, args),
  },

  create_bank_transaction: {
    schema: z.object({
      type: z.enum(["SPEND", "RECEIVE"]),
      contact_id: uuidString.optional(),
      contact_name: z.string().min(1).max(200).optional(),
      bank_account_id: uuidString.optional(),
      bank_account_code: z.string().min(1).max(32).optional(),
      line_items: z.array(lineItemSchema).min(1).max(200),
      line_amount_types: z.string().max(16).optional(),
      date: dateString.optional(),
      reference: z.string().min(1).max(256).optional(),
      is_reconciled: z.boolean().optional(),
    }),
    description:
      "Record a Spend Money (money out) or Receive Money (money in, not invoice-linked) bank transaction. Defaults to GST-inclusive — matches what you see on a NZ bank statement. Each line item requires an account_code.",
    handler: (env, args) => createBankTransactionImpl(env, args),
  },

  list_bank_transactions: {
    schema: z.object({ page: z.number().int().min(1).max(10000).optional() }),
    description: "List bank transactions in Xero (100 per page).",
    handler: (env, args) => listBankTransactionsImpl(env, args),
  },

  get_profit_and_loss: {
    schema: z.object({
      from_date: dateString.optional(),
      to_date: dateString.optional(),
    }),
    description: "Get the Profit & Loss report for a date range.",
    handler: (env, args) => getProfitAndLossImpl(env, args),
  },

  get_balance_sheet: {
    schema: z.object({ date: dateString.optional() }),
    description: "Get the Balance Sheet report as of a specific date.",
    handler: (env, args) => getBalanceSheetImpl(env, args),
  },
});

// ── Public surface for index.ts ───────────────────────────────────────────────

export const toolDefinitions = xeroTools.toolDefinitions;

/**
 * Tools that change financial records or contact a customer.
 *
 * These share the 60/min RATE_LIMIT_MCP budget with every read tool, which means a
 * model stuck in a retry loop could send dozens of real invoice emails or record
 * duplicate payments inside a minute. They get their own, far tighter budget.
 *
 * Kept in sync with the tool map by a test — any new create_/update_/email_ tool that
 * is not listed here fails the suite rather than silently bypassing the budget.
 */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "create_contact",
  "update_contact",
  "create_invoice",
  "update_invoice",
  "email_invoice",
  "create_payment",
  "create_bank_transaction",
]);

async function enforceWriteBudget(env: Env, name: string): Promise<void> {
  const limiter = env.RATE_LIMIT_WRITE;
  // Fail open when the binding is absent or unavailable, matching the toolkit's
  // createRateLimit behaviour — a broken limiter must not take the server down.
  if (!limiter) return;
  try {
    const { success } = await limiter.limit({ key: "write" });
    if (success) return;
  } catch {
    return;
  }
  throw new ToolError({
    userMessage: `Too many write operations in a short window — "${name}" was NOT performed. Wait a minute and try again.`,
    internalMessage: `write budget exceeded on ${name}`,
    status: 429,
  });
}

export async function dispatchToolCall(
  env: Env,
  name: string,
  args: unknown,
): Promise<string> {
  if (MUTATING_TOOLS.has(name)) await enforceWriteBudget(env, name);
  // Per-tool implementations return strings; defineTools dispatches and returns unknown.
  const result = await xeroTools.dispatch(env, name, args);
  return typeof result === "string" ? result : JSON.stringify(result, null, 2);
}
