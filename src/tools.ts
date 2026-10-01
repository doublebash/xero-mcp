import { defineTools, ToolError } from "@bashco/mcp-toolkit";
import { z } from "zod";
import {
  sanitizeAccountList,
  sanitizeAttachment,
  sanitizeBankTransaction,
  sanitizeBankTransactionList,
  sanitizeContact,
  sanitizeContactList,
  sanitizeCreditNoteList,
  sanitizeInvoice,
  sanitizeInvoiceList,
  sanitizeOrganisation,
  sanitizeOverpaymentList,
  sanitizePayment,
  sanitizePaymentList,
  sanitizeReport,
  sanitizeTaxRateList,
  sanitizeTrackingCategoryList,
  summariseAgedBalances,
} from "./sanitize.js";
import { SCOPES, decodeAccessTokenClaims, getAuthContext } from "./auth.js";
import type { Env } from "./types.js";
import { xeroGet, xeroPost, xeroPut, xeroPutBinary } from "./xero.js";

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

// ── Query helpers ──────────────────────────────────────────────────────────────

/** Xero where-clause date literal. Input is already a validated YYYY-MM-DD. */
function xeroDateTime(date: string): string {
  const [y, m, d] = date.split("-");
  return `DateTime(${y},${m},${d})`;
}

/** Appends Date>= / Date<= clauses for an optional from/to range. */
function pushDateRange(parts: string[], from?: string, to?: string, field = "Date"): void {
  if (from && to && from > to) {
    throw ToolError.validation(`from_date (${from}) is after to_date (${to})`);
  }
  if (from) parts.push(`${field}>=${xeroDateTime(from)}`);
  if (to) parts.push(`${field}<=${xeroDateTime(to)}`);
}

/** Paged list params, with a where clause only when there is something to filter on. */
function listParams(page: number | undefined, whereParts: string[]): Record<string, string> {
  const params: Record<string, string> = { page: String(page ?? 1) };
  if (whereParts.length) params["where"] = whereParts.join("&&");
  return params;
}

/**
 * List output is compact JSON. Pretty-printing a 100-row page roughly doubles its size
 * in the model's context for no gain — the model doesn't need the indentation.
 */
function listJson(rows: unknown[]): string {
  return JSON.stringify(rows);
}

// ── Idempotency ────────────────────────────────────────────────────────────────
//
// Create tools send an Idempotency-Key derived from the tool name, its arguments and
// today's UTC date. A retried call — by the toolkit's PUT retry loop, or by a model that
// re-sends after a timeout — reuses the key, and Xero replays the first response rather
// than recording a second payment. The date bounds it: the same call tomorrow is new.
//
// Update and email tools deliberately get no key. Setting a due date to X, then Y, then
// X again is three genuine changes; a deterministic key would silently replay the first.

async function idempotencyKey(tool: string, args: unknown): Promise<string> {
  const material = `${tool}|${todayUtc()}|${stableStringify(args)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `xero-mcp-${hex}`;
}

/** JSON with object keys sorted, so key order in the model's call can't change the hash. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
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
  return listJson(sanitizeContactList(contacts));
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

  const data = (await xeroPost("/Contacts", env, { Contacts: [payload] }, {
    idempotencyKey: await idempotencyKey("create_contact", args),
  })) as {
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
  return listJson(sanitizeAccountList(accounts));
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
  return listJson(sanitizeInvoiceList(invoices));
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

  const data = (await xeroPost("/Invoices", env, { Invoices: [payload] }, {
    idempotencyKey: await idempotencyKey("create_invoice", args),
  })) as {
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
  const data = (await xeroPut("/Payments", env, { Payments: [payment] }, {
    idempotencyKey: await idempotencyKey("create_payment", args),
  })) as {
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
  const data = (await xeroPut("/BankTransactions", env, { BankTransactions: [payload] }, {
    idempotencyKey: await idempotencyKey("create_bank_transaction", args),
  })) as {
    BankTransactions?: unknown[];
  };
  const created = data.BankTransactions?.[0];
  if (!created) return "Bank transaction created but no data returned.";
  return `Bank transaction recorded:\n${JSON.stringify(sanitizeBankTransaction(created), null, 2)}`;
}

const BANK_TRANSACTION_TYPES = [
  "SPEND",
  "RECEIVE",
  "SPEND-TRANSFER",
  "RECEIVE-TRANSFER",
  "SPEND-OVERPAYMENT",
  "RECEIVE-OVERPAYMENT",
  "SPEND-PREPAYMENT",
  "RECEIVE-PREPAYMENT",
] as const;

async function listBankTransactionsImpl(
  env: Env,
  args: {
    bank_account_id?: string;
    from_date?: string;
    to_date?: string;
    is_reconciled?: boolean;
    type?: (typeof BANK_TRANSACTION_TYPES)[number];
    contact_id?: string;
    status?: "AUTHORISED" | "DELETED";
    modified_since?: string;
    page?: number;
  },
): Promise<string> {
  const where: string[] = [];
  if (args.bank_account_id) where.push(`BankAccount.AccountID=Guid("${args.bank_account_id}")`);
  pushDateRange(where, args.from_date, args.to_date);
  if (args.is_reconciled !== undefined) where.push(`IsReconciled==${args.is_reconciled}`);
  if (args.type) where.push(`Type=="${args.type}"`);
  if (args.contact_id) where.push(`Contact.ContactID=Guid("${args.contact_id}")`);
  if (args.status) where.push(`Status=="${args.status}"`);
  const params = listParams(args.page, where);
  params["order"] = "Date DESC";
  const headers = args.modified_since
    ? { "If-Modified-Since": `${args.modified_since}T00:00:00` }
    : undefined;
  const data = (await xeroGet("/BankTransactions", env, params, headers)) as {
    BankTransactions?: unknown[];
  };
  const txns = data.BankTransactions ?? [];
  if (!txns.length) return "No bank transactions found.";
  return listJson(sanitizeBankTransactionList(txns));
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

async function getConnectionInfoImpl(env: Env): Promise<string> {
  const auth = await getAuthContext(env);
  if (!auth) return "Xero is not connected. Visit /oauth/start to authorise.";
  const claims = decodeAccessTokenClaims(auth.accessToken);
  if (!claims) return "Connected, but the access token could not be decoded to list its scopes.";
  const requested = SCOPES.split(" ");
  const missing = requested.filter((s) => !claims.scopes.includes(s));
  return JSON.stringify({
    tenantId: auth.tenantId,
    tokenExpiresAt: claims.expiresAt,
    grantedScopes: claims.scopes,
    missingScopes: missing,
    ...(missing.length
      ? {
          fix: "Re-authorise at /oauth/start. If a scope is still missing afterwards, Xero did not grant it to this app — check the app's scopes in the Xero developer portal.",
        }
      : {}),
  });
}

async function getBankSummaryImpl(
  env: Env,
  args: { from_date?: string; to_date?: string },
): Promise<string> {
  const params: Record<string, string> = {};
  if (args.from_date) params["fromDate"] = args.from_date;
  if (args.to_date) params["toDate"] = args.to_date;
  const data = await xeroGet("/Reports/BankSummary", env, params);
  return sanitizeReport(data);
}

// 10 pages × 100 invoices. Enough for a solo operator's open ledger many times over;
// past that the output says so rather than quietly under-reporting what's owed.
const AGED_MAX_PAGES = 10;
const XERO_PAGE_SIZE = 100;

async function getAgedBalancesImpl(
  env: Env,
  args: { type?: (typeof VALID_INVOICE_TYPES)[number] },
): Promise<string> {
  const type = args.type ?? "ACCREC";
  const invoices: unknown[] = [];
  let truncated = false;
  for (let page = 1; page <= AGED_MAX_PAGES; page += 1) {
    const data = (await xeroGet("/Invoices", env, {
      page: String(page),
      where: `Type=="${type}"&&Status=="AUTHORISED"`,
      summaryOnly: "true",
    })) as { Invoices?: unknown[] };
    const batch = data.Invoices ?? [];
    invoices.push(...batch);
    if (batch.length < XERO_PAGE_SIZE) break;
    if (page === AGED_MAX_PAGES) truncated = true;
  }
  const today = todayUtc();
  const summary = summariseAgedBalances(invoices, today);
  if (summary.contacts.length === 0) {
    return type === "ACCREC" ? "Nothing outstanding — no unpaid invoices." : "Nothing outstanding — no unpaid bills.";
  }
  return JSON.stringify({
    type: type === "ACCREC" ? "receivables (owed to you)" : "payables (you owe)",
    asOf: today,
    ...(truncated
      ? { warning: `Only the first ${AGED_MAX_PAGES * XERO_PAGE_SIZE} open invoices were aged; totals are incomplete.` }
      : {}),
    ...summary,
  });
}

async function listPaymentsImpl(
  env: Env,
  args: {
    from_date?: string;
    to_date?: string;
    status?: "AUTHORISED" | "DELETED";
    is_reconciled?: boolean;
    invoice_id?: string;
    page?: number;
  },
): Promise<string> {
  const where: string[] = [];
  pushDateRange(where, args.from_date, args.to_date);
  if (args.status) where.push(`Status=="${args.status}"`);
  if (args.is_reconciled !== undefined) where.push(`IsReconciled==${args.is_reconciled}`);
  if (args.invoice_id) where.push(`Invoice.InvoiceID=Guid("${args.invoice_id}")`);
  const params = listParams(args.page, where);
  params["order"] = "Date DESC";
  const data = (await xeroGet("/Payments", env, params)) as { Payments?: unknown[] };
  const payments = data.Payments ?? [];
  if (!payments.length) return "No payments found.";
  return listJson(sanitizePaymentList(payments));
}

const CREDIT_NOTE_STATUSES = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID", "VOIDED", "DELETED"] as const;

async function listCreditNotesImpl(
  env: Env,
  args: {
    type?: "ACCRECCREDIT" | "ACCPAYCREDIT";
    status?: (typeof CREDIT_NOTE_STATUSES)[number];
    contact_id?: string;
    from_date?: string;
    to_date?: string;
    page?: number;
  },
): Promise<string> {
  const where: string[] = [];
  if (args.type) where.push(`Type=="${args.type}"`);
  if (args.status) where.push(`Status=="${args.status}"`);
  if (args.contact_id) where.push(`Contact.ContactID=Guid("${args.contact_id}")`);
  pushDateRange(where, args.from_date, args.to_date);
  const data = (await xeroGet("/CreditNotes", env, listParams(args.page, where))) as {
    CreditNotes?: unknown[];
  };
  const notes = data.CreditNotes ?? [];
  if (!notes.length) return "No credit notes found.";
  return listJson(sanitizeCreditNoteList(notes));
}

async function listOverpaymentsImpl(
  env: Env,
  args: {
    type?: "RECEIVE-OVERPAYMENT" | "SPEND-OVERPAYMENT";
    status?: "AUTHORISED" | "PAID" | "VOIDED";
    contact_id?: string;
    page?: number;
  },
): Promise<string> {
  const where: string[] = [];
  if (args.type) where.push(`Type=="${args.type}"`);
  if (args.status) where.push(`Status=="${args.status}"`);
  if (args.contact_id) where.push(`Contact.ContactID=Guid("${args.contact_id}")`);
  const data = (await xeroGet("/Overpayments", env, listParams(args.page, where))) as {
    Overpayments?: unknown[];
  };
  const items = data.Overpayments ?? [];
  if (!items.length) return "No overpayments found.";
  return listJson(sanitizeOverpaymentList(items));
}

async function listTaxRatesImpl(env: Env, args: { include_inactive?: boolean }): Promise<string> {
  const params: Record<string, string> = {};
  if (!args.include_inactive) params["where"] = `Status=="ACTIVE"`;
  const data = (await xeroGet("/TaxRates", env, params)) as { TaxRates?: unknown[] };
  const rates = data.TaxRates ?? [];
  if (!rates.length) return "No tax rates found.";
  return listJson(sanitizeTaxRateList(rates));
}

async function listTrackingCategoriesImpl(
  env: Env,
  args: { include_archived?: boolean },
): Promise<string> {
  const params: Record<string, string> = {};
  if (args.include_archived) params["includeArchived"] = "true";
  const data = (await xeroGet("/TrackingCategories", env, params)) as {
    TrackingCategories?: unknown[];
  };
  const cats = data.TrackingCategories ?? [];
  if (!cats.length) return "No tracking categories set up.";
  return listJson(sanitizeTrackingCategoryList(cats));
}

// ── Attachments ────────────────────────────────────────────────────────────────

const ATTACHMENT_ENDPOINTS = {
  bank_transaction: "BankTransactions",
  invoice: "Invoices",
  credit_note: "CreditNotes",
  contact: "Contacts",
} as const;

const ATTACHMENT_CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  csv: "text/csv",
  txt: "text/plain",
};

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const attachmentFileName = z
  .string()
  .max(100)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._-]*\.(pdf|png|jpe?g|gif|csv|txt)$/i,
    "letters, numbers, spaces, dot, dash or underscore, ending in .pdf/.png/.jpg/.jpeg/.gif/.csv/.txt",
  );

async function loadAttachmentBytes(args: {
  file_url?: string;
  content_base64?: string;
}): Promise<ArrayBuffer> {
  if ((args.file_url === undefined) === (args.content_base64 === undefined)) {
    throw ToolError.validation("Supply exactly one of file_url or content_base64");
  }
  let bytes: ArrayBuffer;
  if (args.content_base64 !== undefined) {
    let binary: string;
    try {
      binary = atob(args.content_base64.replace(/\s/g, ""));
    } catch {
      throw ToolError.validation("content_base64 is not valid base64");
    }
    const arr = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) arr[i] = binary.charCodeAt(i);
    bytes = arr.buffer;
  } else {
    const url = new URL(args.file_url!);
    if (url.protocol !== "https:") throw ToolError.validation("file_url must be an https:// link");
    let res: Response;
    try {
      res = await fetch(url.toString(), { redirect: "follow", signal: AbortSignal.timeout(30_000) });
    } catch (cause) {
      throw new ToolError({
        userMessage: "Could not download file_url",
        internalMessage: `attachment fetch: ${cause instanceof Error ? cause.message : String(cause)}`,
        status: 502,
      });
    }
    if (!res.ok) throw ToolError.validation(`file_url returned HTTP ${res.status}`);
    // Share links (OneDrive, Google Drive, Dropbox) often return a preview web page
    // rather than the file. Uploading that HTML to Xero as "receipt.pdf" is worse than failing.
    if ((res.headers.get("Content-Type") ?? "").includes("text/html")) {
      throw ToolError.validation(
        "file_url returned a web page, not a file. Use a direct-download link (e.g. Dropbox ?dl=1, OneDrive 'download' link).",
      );
    }
    const declared = Number(res.headers.get("Content-Length") ?? "0");
    if (declared > MAX_ATTACHMENT_BYTES) {
      throw ToolError.validation(`File is larger than the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB limit`);
    }
    bytes = await res.arrayBuffer();
  }
  if (bytes.byteLength === 0) throw ToolError.validation("File is empty");
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw ToolError.validation(`File is larger than the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB limit`);
  }
  return bytes;
}

async function createAttachmentImpl(
  env: Env,
  args: {
    entity_type: keyof typeof ATTACHMENT_ENDPOINTS;
    entity_id: string;
    file_name: string;
    file_url?: string;
    content_base64?: string;
  },
): Promise<string> {
  const ext = args.file_name.split(".").pop()!.toLowerCase();
  const contentType = ATTACHMENT_CONTENT_TYPES[ext];
  if (!contentType) throw ToolError.validation(`Unsupported file type: .${ext}`);
  const bytes = await loadAttachmentBytes(args);
  const path =
    `/${ATTACHMENT_ENDPOINTS[args.entity_type]}/${encodeURIComponent(args.entity_id)}` +
    `/Attachments/${encodeURIComponent(args.file_name)}`;
  const data = (await xeroPutBinary(path, env, bytes, contentType)) as
    | { Attachments?: unknown[] }
    | undefined;
  const att = data?.Attachments?.[0];
  if (!att) return `Attached ${args.file_name} to ${args.entity_type} ${args.entity_id}.`;
  return `Attachment added:\n${JSON.stringify(sanitizeAttachment(att), null, 2)}`;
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
      "Record a payment against an invoice (money received) or bill (money paid). Marks it PAID when the full amount is covered and posts to the given bank account. Once recorded, Xero's Reconcile screen suggests it as the match for the bank-feed line with the same amount — the user still clicks OK there; the API cannot reconcile. Use the bank-feed line's exact amount and date. Repeating an identical call on the same day is treated as a retry and does not create a second payment.",
    handler: (env, args) => createPaymentImpl(env, args),
  },

  create_bank_transaction: {
    // .strict() so a caller still sending the removed is_reconciled flag gets an error
    // instead of having it silently stripped and believing the transaction was reconciled.
    schema: z
      .object({
        type: z.enum(["SPEND", "RECEIVE"]),
        contact_id: uuidString.optional(),
        contact_name: z.string().min(1).max(200).optional(),
        bank_account_id: uuidString.optional(),
        bank_account_code: z.string().min(1).max(32).optional(),
        line_items: z.array(lineItemSchema).min(1).max(200),
        line_amount_types: z.string().max(16).optional(),
        date: dateString.optional(),
        reference: z.string().min(1).max(256).optional(),
      })
      .strict(),
    description:
      "Record a Spend Money (money out) or Receive Money (money in, not invoice-linked) bank transaction. Defaults to GST-inclusive — matches what you see on a NZ bank statement. Each line item requires an account_code. For an account with a bank feed, use the feed line's exact amount and date: Xero's Reconcile screen will then suggest this transaction as the match and the user clicks OK. It is created unreconciled — there is deliberately no way to mark it reconciled here, because that bypasses the feed line and leaves it behind as a duplicate. Repeating an identical call on the same day is treated as a retry and does not create a second transaction.",
    handler: (env, args) => createBankTransactionImpl(env, args),
  },

  list_bank_transactions: {
    schema: z.object({
      bank_account_id: uuidString.optional(),
      from_date: dateString.optional(),
      to_date: dateString.optional(),
      is_reconciled: z.boolean().optional(),
      type: z.enum(BANK_TRANSACTION_TYPES).optional(),
      contact_id: uuidString.optional(),
      status: z.enum(["AUTHORISED", "DELETED"]).optional(),
      modified_since: dateString.optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List spend/receive money transactions recorded in Xero, newest first, 100 per page. Filter by bank account (AccountID from list_accounts type=BANK), date range, reconciled state, type, contact or status; modified_since returns only records changed since that date. These are Xero's accounting records — NOT the raw bank-feed statement lines, which Xero's API does not expose. Invoice payments are not included; use list_payments for those.",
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

  get_connection_info: {
    schema: z.object({}),
    description:
      "Diagnose the Xero connection: which tenant it points at, when the access token expires, which OAuth scopes Xero actually granted, and which scopes this server requests but doesn't have. Use it when a tool fails with a 401.",
    handler: (env) => getConnectionInfoImpl(env),
  },

  get_bank_summary: {
    schema: z.object({
      from_date: dateString.optional(),
      to_date: dateString.optional(),
    }),
    description:
      "Get the Bank Summary report: opening balance, cash received, cash spent and closing balance for every bank account over a date range. Balances reflect what is recorded and reconciled in Xero, not the live bank balance.",
    handler: (env, args) => getBankSummaryImpl(env, args),
  },

  get_aged_balances: {
    schema: z.object({ type: z.enum(VALID_INVOICE_TYPES).optional() }),
    description:
      "Who owes you money (ACCREC, default) or who you owe (ACCPAY), aged by days past due: current, 1-30, 31-60, 61-90, 90+. Returns totals per currency, a per-contact breakdown sorted by amount, and the most overdue invoices. Use it to decide who to chase. Ages today's outstanding balance; it is not a historical as-at report.",
    handler: (env, args) => getAgedBalancesImpl(env, args),
  },

  list_payments: {
    schema: z.object({
      from_date: dateString.optional(),
      to_date: dateString.optional(),
      status: z.enum(["AUTHORISED", "DELETED"]).optional(),
      is_reconciled: z.boolean().optional(),
      invoice_id: uuidString.optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List payments recorded against invoices and bills, newest first, 100 per page. Filter by date range, status, reconciled state or invoice. Use it to check whether a bank-feed amount already has a matching payment before recording a new one.",
    handler: (env, args) => listPaymentsImpl(env, args),
  },

  list_credit_notes: {
    schema: z.object({
      type: z.enum(["ACCRECCREDIT", "ACCPAYCREDIT"]).optional(),
      status: z.enum(CREDIT_NOTE_STATUSES).optional(),
      contact_id: uuidString.optional(),
      from_date: dateString.optional(),
      to_date: dateString.optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List credit notes: ACCRECCREDIT (credit you gave a customer) or ACCPAYCREDIT (credit a supplier gave you). remainingCredit shows what is still unallocated. 100 per page.",
    handler: (env, args) => listCreditNotesImpl(env, args),
  },

  list_overpayments: {
    schema: z.object({
      type: z.enum(["RECEIVE-OVERPAYMENT", "SPEND-OVERPAYMENT"]).optional(),
      status: z.enum(["AUTHORISED", "PAID", "VOIDED"]).optional(),
      contact_id: uuidString.optional(),
      page: z.number().int().min(1).max(10000).optional(),
    }),
    description:
      "List overpayments: money received from a customer (RECEIVE-OVERPAYMENT) or paid to a supplier (SPEND-OVERPAYMENT) beyond what was invoiced. remainingCredit shows what is still unallocated. 100 per page.",
    handler: (env, args) => listOverpaymentsImpl(env, args),
  },

  list_tax_rates: {
    schema: z.object({ include_inactive: z.boolean().optional() }),
    description:
      "List the organisation's tax rates. Use the taxType value as a line item's tax_type when creating invoices or bank transactions, rather than guessing a code. Active rates only unless include_inactive is true.",
    handler: (env, args) => listTaxRatesImpl(env, args),
  },

  list_tracking_categories: {
    schema: z.object({ include_archived: z.boolean().optional() }),
    description:
      "List tracking categories (e.g. Region, Project) and their options. Active only unless include_archived is true.",
    handler: (env, args) => listTrackingCategoriesImpl(env, args),
  },

  create_attachment: {
    schema: z
      .object({
        entity_type: z.enum(["bank_transaction", "invoice", "credit_note", "contact"]),
        entity_id: uuidString,
        file_name: attachmentFileName,
        file_url: z.string().url().max(2048).optional(),
        content_base64: z.string().min(1).max(700_000).optional(),
      })
      .strict(),
    description:
      "Attach a receipt or document to a bank transaction, invoice/bill, credit note or contact. Supply exactly one of file_url (an https direct-download link; share-preview pages are rejected) or content_base64 (the file's bytes, base64-encoded — practical only for small files, as MCP requests are capped at about 1 MB). Supported: pdf, png, jpg, jpeg, gif, csv, txt, up to 10 MB. The extension of file_name sets the file type.",
    handler: (env, args) => createAttachmentImpl(env, args),
  },
});

// ── Public surface for index.ts ───────────────────────────────────────────────

/**
 * MCP tool annotations. They let a client run reads without asking and require
 * confirmation before anything that writes to the books or emails a customer.
 * defineTools has no slot for them, so they live here and are merged in below; a test
 * fails if a tool is missing an entry or its readOnlyHint disagrees with MUTATING_TOOLS.
 */
interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

const read = (title: string): ToolAnnotations => ({
  title,
  readOnlyHint: true,
  openWorldHint: false,
});

const write = (
  title: string,
  opts: { destructive: boolean; idempotent?: boolean; openWorld?: boolean },
): ToolAnnotations => ({
  title,
  readOnlyHint: false,
  destructiveHint: opts.destructive,
  idempotentHint: opts.idempotent ?? false,
  openWorldHint: opts.openWorld ?? false,
});

export const TOOL_ANNOTATIONS: Readonly<Record<string, ToolAnnotations>> = {
  get_organisation: read("Get organisation"),
  get_connection_info: read("Check Xero connection"),
  list_contacts: read("List contacts"),
  get_contact: read("Get contact"),
  list_accounts: read("List chart of accounts"),
  list_invoices: read("List invoices and bills"),
  get_invoice: read("Get invoice"),
  list_bank_transactions: read("List bank transactions"),
  list_payments: read("List payments"),
  list_credit_notes: read("List credit notes"),
  list_overpayments: read("List overpayments"),
  list_tax_rates: read("List tax rates"),
  list_tracking_categories: read("List tracking categories"),
  get_profit_and_loss: read("Profit & Loss report"),
  get_balance_sheet: read("Balance Sheet report"),
  get_bank_summary: read("Bank Summary report"),
  get_aged_balances: read("Aged receivables / payables"),
  // Creates carry an Idempotency-Key, but only within the same UTC day, so they are not
  // advertised as idempotent — that hint invites clients to retry freely.
  create_contact: write("Create contact", { destructive: false }),
  create_invoice: write("Create invoice or bill", { destructive: false }),
  create_payment: write("Record payment", { destructive: false }),
  create_bank_transaction: write("Record bank transaction", { destructive: false }),
  create_attachment: write("Attach file", { destructive: false }),
  // Updates overwrite fields in place, and update_invoice can void.
  update_contact: write("Update contact", { destructive: true, idempotent: true }),
  update_invoice: write("Update invoice", { destructive: true }),
  email_invoice: write("Email invoice to customer", { destructive: false, openWorld: true }),
};

export const toolDefinitions = xeroTools.toolDefinitions.map((def) => {
  const annotations = TOOL_ANNOTATIONS[def.name];
  return annotations ? { ...def, annotations } : def;
});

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
  "create_attachment",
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
